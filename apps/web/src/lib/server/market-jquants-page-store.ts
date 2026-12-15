import type { Bar, Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { sha256 } from './v03/artifacts.ts';

type PagePhase = 'master' | 'prices';
type PageScope = { jobId: string; sessionDate: string };
type PageIdentity = PageScope & { phase: PagePhase; cursor: string | null };
type PageRows =
	| { phase: 'master'; items: readonly { code: string; instrument: Instrument | null }[] }
	| { phase: 'prices'; items: readonly { code: string; bar: Bar }[]; skipped: number };
type PageContent = PageIdentity & { nextCursor: string | null; observedAt: string } & PageRows;

interface PageBucket {
	get(key: string): Promise<Pick<R2ObjectBody, 'arrayBuffer'> | null>;
	put(
		key: string,
		value: Uint8Array<ArrayBuffer>,
		options: { onlyIf: { etagDoesNotMatch: string }; httpMetadata: { contentType: string } }
	): Promise<unknown>;
}

export interface JQuantsPagePart extends PageIdentity {
	nextCursor: string | null;
	ordinal: number;
	/** Includes unsupported master entries or untraded price rows. */
	rowCount: number;
	skipped: number;
	observedAt: string;
	key: string;
	hash: string;
}

const artifactPrefix = 'market-data/jquants/v1/';
const partFields = `job_id AS jobId, session_date AS sessionDate, phase, input_cursor AS cursor,
	next_cursor AS nextCursor, ordinal, row_count AS rowCount, skipped_count AS skipped,
	observed_at AS observedAt, artifact_key AS key, artifact_sha256 AS hash`;
const pageIdentity = `job_id = ?1 AND session_date = ?2 AND phase = ?3 AND input_cursor IS ?4`;
const unindexedPage = `${pageIdentity} AND artifact_sha256 = ?5 AND symbols_indexed = 0`;
const unindexedCommittedPages = `FROM market_jquants_pages AS page
	WHERE symbols_indexed = 0 AND EXISTS (
	  SELECT 1 FROM market_daily_scans AS scan
	  WHERE scan.id = page.job_id AND scan.session_date = page.session_date
	    AND scan.mode = 'live' AND scan.exchange = 'JP' AND scan.provider = 'jquants'
	    AND scan.status = 'complete'
	)`;

// The same predicate is checked before staging an object and inside the atomic insert.
const nextOrdinal = `SELECT coalesce(previous.ordinal, 0) + 1 AS ordinal
	FROM market_daily_scans AS scan
	LEFT JOIN market_jquants_pages AS previous ON previous.job_id = scan.id AND previous.phase = ?3
	  AND previous.ordinal = (SELECT max(ordinal) FROM market_jquants_pages WHERE job_id = ?1 AND phase = ?3)
	WHERE scan.id = ?1 AND scan.session_date = ?2 AND scan.mode = 'live'
	  AND scan.exchange = 'JP' AND scan.provider = 'jquants'
	  AND scan.status = 'active' AND scan.lease_token = ?7 AND scan.available_at > ?8
	  AND (previous.ordinal IS NULL OR previous.next_cursor IS NOT NULL)
	  AND previous.next_cursor IS ?4
	  AND (previous.observed_at IS NULL OR previous.observed_at <= ?6)
	  AND (?5 IS NULL OR NOT EXISTS (
	    SELECT 1 FROM market_jquants_pages WHERE job_id = ?1 AND phase = ?3 AND input_cursor = ?5
	  ))
	  AND (?3 = 'master' OR EXISTS (
	    SELECT 1 FROM market_jquants_pages WHERE job_id = ?1 AND phase = 'master'
	      AND next_cursor IS NULL AND observed_at <= ?6
	  ))`;

function artifactKey({ jobId, sessionDate, phase }: PageIdentity, hash: string) {
	return `${artifactPrefix}${jobId}/${sessionDate}/${phase}/${hash}.json`;
}

function validateScope({ jobId, sessionDate }: PageScope) {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId) || !isProviderSession(sessionDate)) {
		throw new Error('Invalid J-Quants page scope');
	}
}

function validatePhase(phase: PagePhase) {
	if (phase !== 'master' && phase !== 'prices') throw new Error('Invalid J-Quants page phase');
}

function validateCursor(cursor: string | null) {
	if (cursor !== null && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 4096)) {
		throw new Error('Invalid J-Quants page cursor');
	}
}

function countRows(page: PageContent) {
	if (!Array.isArray(page.items)) throw new Error('Invalid J-Quants page rows');
	const codes = new Set<string>();
	for (const { code } of page.items) {
		if (typeof code !== 'string' || !/^[A-Z0-9]{4}[0-9]$/.test(code) || codes.has(code)) {
			throw new Error('Invalid J-Quants page issue code');
		}
		codes.add(code);
	}
	if (page.phase === 'master') {
		let skipped = 0;
		for (const { code, instrument } of page.items) {
			if (instrument === null) skipped++;
			else if (
				instrument?.id !== `jquants:${code}` ||
				instrument.symbol !== code ||
				instrument.provider !== 'jquants' ||
				instrument.market !== 'JP'
			) {
				throw new Error('Invalid J-Quants page instrument');
			}
		}
		return { rowCount: page.items.length, skipped };
	}
	if (
		!Number.isSafeInteger(page.skipped + page.items.length) ||
		!Number.isSafeInteger(page.skipped) ||
		page.skipped < 0
	) {
		throw new Error('Invalid J-Quants skipped price count');
	}
	for (const { bar } of page.items) {
		if (
			bar?.session !== page.sessionDate ||
			bar.basis !== 'raw' ||
			bar.adjustedClose !== null ||
			bar.availableAt !== page.observedAt ||
			typeof bar.revision !== 'string' ||
			bar.revision.length === 0
		) {
			throw new Error('Invalid J-Quants page bar');
		}
	}
	return { rowCount: page.items.length + page.skipped, skipped: page.skipped };
}

function* indexBatches(rows: readonly (readonly unknown[])[]) {
	const encoder = new TextEncoder();
	// Keep each bound JSON string below D1's 2,000,000-byte limit.
	const byteLimit = 1_500_000;
	let group: string[] = [];
	let bytes = 2;
	for (const row of rows) {
		const entry = JSON.stringify(row);
		const entryBytes = encoder.encode(entry).byteLength + 1;
		if (entryBytes + 2 > byteLimit) throw new Error('J-Quants symbol index entry is too large');
		if (bytes + entryBytes > byteLimit) {
			yield `[${group.join(',')}]`;
			group = [];
			bytes = 2;
		}
		group.push(entry);
		bytes += entryBytes;
	}
	if (group.length) yield `[${group.join(',')}]`;
}

export class MarketJQuantsPageStore {
	private readonly db: D1Database;
	private readonly bucket: PageBucket;
	private readonly now: () => number;

	constructor(db: D1Database, bucket: PageBucket, { now = Date.now } = {}) {
		this.db = db;
		this.bucket = bucket;
		this.now = now;
	}

	async getPage(page: PageIdentity): Promise<JQuantsPagePart | null> {
		validateScope(page);
		validatePhase(page.phase);
		validateCursor(page.cursor);
		const checkpoint = await this.db
			.prepare(
				`SELECT ${partFields}, symbols_indexed AS symbolsIndexed
				FROM market_jquants_pages WHERE ${pageIdentity}`
			)
			.bind(page.jobId, page.sessionDate, page.phase, page.cursor)
			.first<JQuantsPagePart & { symbolsIndexed: number }>();
		if (!checkpoint) return null;
		const { symbolsIndexed, ...part } = checkpoint;
		if (!symbolsIndexed) await this.reindexPart(part);
		return part;
	}

	private async indexStatements(page: PageContent, hash: string): Promise<D1PreparedStatement[]> {
		const args = [page.jobId, page.sessionDate, page.phase, page.cursor, hash];
		const rows =
			page.phase === 'master'
				? await Promise.all(
						page.items.map(async ({ code, instrument }) => {
							if (!instrument) return [code, null, null];
							const instrumentJson = JSON.stringify(instrument);
							const instrumentHash = await sha256(new TextEncoder().encode(instrumentJson));
							return [code, instrumentHash, instrumentJson];
						})
					)
				: page.items.map(({ code, bar }, offset) => [code, bar.revision, offset]);
		const batches = Array.from(indexBatches(rows), (batch) => batch);
		if (page.phase === 'master') {
			const catalogSql = `INSERT OR IGNORE INTO market_jquants_instrument_catalog (instrument_hash, instrument_json)
				SELECT json_extract(entry.value, '$[1]'), json_extract(entry.value, '$[2]')
				FROM json_each(?1) AS entry WHERE json_extract(entry.value, '$[1]') IS NOT NULL`;
			const refsSql = `INSERT INTO market_jquants_master_entry_refs (job_id, phase, ordinal, code, instrument_hash)
				SELECT job_id, phase, ordinal, json_extract(entry.value, '$[0]'), json_extract(entry.value, '$[1]')
				FROM market_jquants_pages CROSS JOIN json_each(?6) AS entry WHERE ${unindexedPage}`;
			return [
				...batches.map((batch) => this.db.prepare(catalogSql).bind(batch)),
				...batches.map((batch) => this.db.prepare(refsSql).bind(...args, batch)),
				this.db
					.prepare(
						`UPDATE market_jquants_pages SET symbols_indexed = 1 WHERE ${unindexedPage}
						RETURNING ${partFields}`
					)
					.bind(...args)
			];
		}
		const target =
			'market_jquants_price_entries (job_id, phase, ordinal, code, revision, item_offset)';
		const fields = `json_extract(entry.value, '$[0]'), json_extract(entry.value, '$[1]')`;
		const sql = `INSERT INTO ${target}
			SELECT job_id, phase, ordinal, ${fields}
			${page.phase === 'prices' ? ", json_extract(entry.value, '$[2]')" : ''}
			FROM market_jquants_pages CROSS JOIN json_each(?6) AS entry
			WHERE ${unindexedPage}`;
		// The marker follows all symbol writes in the same transaction, including for empty pages.
		// Existing indexed checkpoints no-op, while duplicates on a different page roll back the batch.
		return [
			...batches.map((batch) => this.db.prepare(sql).bind(...args, batch)),
			this.db
				.prepare(
					`UPDATE market_jquants_pages SET symbols_indexed = 1 WHERE ${unindexedPage}
					RETURNING ${partFields}`
				)
				.bind(...args)
		];
	}

	private async reindexPart(part: JQuantsPagePart): Promise<boolean> {
		const page = await this.readPart(part);
		const results = await this.db.batch<JQuantsPagePart>(
			await this.indexStatements(page, part.hash)
		);
		return !!results.at(-1)?.results.length;
	}

	async hasUnindexedCommittedPages(): Promise<boolean> {
		return (await this.db.prepare(`SELECT 1 ${unindexedCommittedPages} LIMIT 1`).first()) !== null;
	}

	async reindexCommittedPages(limit = 10): Promise<{ indexed: number; failed: number }> {
		if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
			throw new Error('Invalid J-Quants index repair limit');
		}
		const { results } = await this.db
			.prepare(
				`SELECT ${partFields} ${unindexedCommittedPages}
				ORDER BY index_repair_failures, session_date DESC, job_id, phase, ordinal LIMIT ?`
			)
			.bind(limit)
			.all<JQuantsPagePart>();
		let indexed = 0;
		let failed = 0;
		for (const part of results) {
			try {
				if (await this.reindexPart(part)) indexed++;
			} catch {
				await this.db
					.prepare(
						`UPDATE market_jquants_pages
						SET index_repair_failures = index_repair_failures + 1 WHERE ${unindexedPage}`
					)
					.bind(part.jobId, part.sessionDate, part.phase, part.cursor, part.hash)
					.run();
				failed++;
			}
		}
		return { indexed, failed };
	}

	async savePage(input: PageContent & { leaseToken: string }): Promise<JQuantsPagePart> {
		const { jobId, sessionDate, phase, cursor, nextCursor, observedAt } = input;
		validateScope(input);
		validatePhase(phase);
		validateCursor(cursor);
		validateCursor(nextCursor);
		if (cursor !== null && cursor === nextCursor) throw new Error('Repeated J-Quants page cursor');
		const observedMs = Date.parse(observedAt);
		if (
			!Number.isFinite(observedMs) ||
			new Date(observedMs).toISOString() !== observedAt ||
			observedMs > this.now()
		) {
			throw new Error('Invalid J-Quants page observation time');
		}
		const { rowCount, skipped } = countRows(input);
		const content = {
			jobId,
			sessionDate,
			cursor,
			nextCursor,
			observedAt,
			phase,
			items: input.items,
			...(input.phase === 'prices' ? { skipped } : {})
		};
		const json = JSON.stringify(content);
		const bytes = new TextEncoder().encode(json);
		const hash = await sha256(bytes);
		const key = artifactKey(input, hash);
		const recover = async () => {
			const existing = await this.getPage(input);
			if (existing && existing.hash !== hash)
				throw new Error('Conflicting J-Quants page checkpoint');
			return existing;
		};
		const existing = await recover();
		if (existing) return existing;

		const args = [jobId, sessionDate, phase, cursor, nextCursor, observedAt, input.leaseToken];
		const next = await this.db
			.prepare(nextOrdinal)
			.bind(...args, this.now())
			.first<number>('ordinal');
		if (next !== null) {
			const index = await this.indexStatements(JSON.parse(json) as PageContent, hash);
			await this.bucket.put(key, bytes, {
				onlyIf: { etagDoesNotMatch: '*' },
				httpMetadata: { contentType: 'application/json' }
			});
			const checkpoint = this.db
				.prepare(
					`INSERT INTO market_jquants_pages
					(job_id, session_date, phase, ordinal, input_cursor, next_cursor, row_count,
					 skipped_count, observed_at, artifact_key, artifact_sha256)
					SELECT ?1, ?2, ?3, ordinal, ?4, ?5, ?9, ?10, ?6, ?11, ?12
					FROM (${nextOrdinal}) WHERE true
						ON CONFLICT DO NOTHING`
				)
				.bind(...args, this.now(), rowCount, skipped, key, hash);
			const results = await this.db.batch<JQuantsPagePart>([checkpoint, ...index]);
			const saved = results.at(-1)?.results[0];
			if (saved) return saved;
		}
		const replay = await recover();
		if (replay) return replay;
		throw new Error('Invalid J-Quants page sequence or scan lease');
	}

	/** Source manifest parts for the internal market pipeline. */
	async listParts(scope: PageScope, phase: PagePhase): Promise<JQuantsPagePart[]> {
		validateScope(scope);
		validatePhase(phase);
		const { results } = await this.db
			.prepare(
				`SELECT ${partFields} FROM market_jquants_pages
				WHERE job_id = ? AND session_date = ? AND phase = ? ORDER BY ordinal`
			)
			.bind(scope.jobId, scope.sessionDate, phase)
			.all<JQuantsPagePart>();
		return results;
	}

	async readPart(part: JQuantsPagePart): Promise<PageContent> {
		validateScope(part);
		validatePhase(part.phase);
		if (!/^[a-f0-9]{64}$/.test(part.hash) || artifactKey(part, part.hash) !== part.key) {
			throw new Error('Invalid J-Quants page artifact key');
		}
		const object = await this.bucket.get(part.key);
		if (!object) throw new Error('J-Quants page artifact not found');
		const bytes = new Uint8Array(await object.arrayBuffer());
		if ((await sha256(bytes)) !== part.hash) throw new Error('J-Quants page artifact is corrupted');
		const page = JSON.parse(new TextDecoder().decode(bytes)) as PageContent;
		if (
			page.jobId !== part.jobId ||
			page.sessionDate !== part.sessionDate ||
			page.phase !== part.phase ||
			page.cursor !== part.cursor ||
			page.nextCursor !== part.nextCursor ||
			page.observedAt !== part.observedAt
		) {
			throw new Error('Mismatched J-Quants page artifact');
		}
		const { rowCount, skipped } = countRows(page);
		if (rowCount !== part.rowCount || skipped !== part.skipped) {
			throw new Error('Mismatched J-Quants page artifact counts');
		}
		return page;
	}
}
