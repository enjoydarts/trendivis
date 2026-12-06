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
			bar.availableAt !== page.observedAt
		) {
			throw new Error('Invalid J-Quants page bar');
		}
	}
	return { rowCount: page.items.length + page.skipped, skipped: page.skipped };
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

	getPage(page: PageIdentity): Promise<JQuantsPagePart | null> {
		validateScope(page);
		validatePhase(page.phase);
		validateCursor(page.cursor);
		return this.db
			.prepare(
				`SELECT ${partFields} FROM market_jquants_pages
				WHERE job_id = ? AND session_date = ? AND phase = ? AND input_cursor IS ?`
			)
			.bind(page.jobId, page.sessionDate, page.phase, page.cursor)
			.first<JQuantsPagePart>();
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
		const bytes = new TextEncoder().encode(JSON.stringify(content));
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
			await this.bucket.put(key, bytes, {
				onlyIf: { etagDoesNotMatch: '*' },
				httpMetadata: { contentType: 'application/json' }
			});
			const saved = await this.db
				.prepare(
					`INSERT INTO market_jquants_pages
					(job_id, session_date, phase, ordinal, input_cursor, next_cursor, row_count,
					 skipped_count, observed_at, artifact_key, artifact_sha256)
					SELECT ?1, ?2, ?3, ordinal, ?4, ?5, ?9, ?10, ?6, ?11, ?12
					FROM (${nextOrdinal}) WHERE true
					ON CONFLICT DO NOTHING RETURNING ${partFields}`
				)
				.bind(...args, this.now(), rowCount, skipped, key, hash)
				.first<JQuantsPagePart>();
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
