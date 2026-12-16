import { isProviderSession } from '@trendivis/providers';
import {
	compressUsCapture,
	isUsCaptureObjectKey,
	readUsCaptureJson
} from './us-capture-storage.ts';

/** Durable per-session EODHD US universe capture. Raw responses live in R2; only
 * the publication window is retained in D1 for bounded, paginated assembly. */

export type UsUniverseListing = {
	symbol: string;
	name: string;
	venue: 'NYSE' | 'Nasdaq';
	/** ETFs retain the provider venue separately; `venue` remains a compatibility bucket. */
	asset?: 'stock' | 'etf';
	etfVenue?: string | null;
	identity: string;
	securityId: string;
};

export type UsUniverseBar = { date: string; close: number | null; volume: number | null };
export type UsUniverseSplit = { session: string; priceFactor: number };
export type UsUniverseRawBar = {
	session: string;
	close: number;
	volume: number;
	adjustedClose?: number | null;
	open?: number;
	high?: number;
	low?: number;
};
export type UsUniverseRawCapture = {
	symbol: string;
	from: string;
	to: string;
	bars: UsUniverseRawBar[];
	splits: UsUniverseSplit[];
};
export type UsUniverseHistory = {
	bars: UsUniverseRawBar[];
	splits: UsUniverseSplit[];
	from: string | null;
	to: string | null;
};
export type UsUniverseRecentRow = UsUniverseListing & {
	hasData: boolean;
	bars: UsUniverseBar[];
	splits: UsUniverseSplit[];
	high52Week?: number | null;
};

export type UsUniverseJob = {
	session: string;
	status: 'running' | 'failed' | 'complete';
	cutoff: string;
	completedAt: number | null;
	expectedCount: number;
	completeCount: number;
	failedCount: number;
	activeCount: number;
	queuedCount: number;
};
export type UsUniverseFx = { date: string; rate: number; observedAt: string; revisionId: string };
export type UsUniverseCompletion = {
	listing: UsUniverseListing;
	token: string;
	recentRows: Omit<UsUniverseRecentRow, keyof UsUniverseListing | 'hasData'> & {
		hasData?: boolean;
	};
	rawBytes: Uint8Array;
	hasData: boolean;
};

const maxPageSize = 500;
const encoder = new TextEncoder();

function isRawCapture(
	value: unknown,
	session: string,
	symbol: string
): value is UsUniverseRawCapture {
	if (!value || typeof value !== 'object') return false;
	const capture = value as Record<string, unknown>;
	if (
		capture.symbol !== symbol ||
		capture.to !== session ||
		typeof capture.from !== 'string' ||
		!isProviderSession(capture.from) ||
		capture.from > session ||
		!Array.isArray(capture.bars) ||
		!Array.isArray(capture.splits)
	)
		return false;
	const seenBars = new Set<string>();
	for (const item of capture.bars) {
		if (!item || typeof item !== 'object') return false;
		const bar = item as Record<string, unknown>;
		if (
			!isProviderSession(bar.session) ||
			bar.session < capture.from ||
			bar.session > session ||
			seenBars.has(bar.session) ||
			typeof bar.close !== 'number' ||
			!Number.isFinite(bar.close) ||
			bar.close <= 0 ||
			typeof bar.volume !== 'number' ||
			!Number.isSafeInteger(bar.volume) ||
			bar.volume < 0 ||
			(bar.adjustedClose !== undefined &&
				bar.adjustedClose !== null &&
				(typeof bar.adjustedClose !== 'number' ||
					!Number.isFinite(bar.adjustedClose) ||
					bar.adjustedClose <= 0))
		)
			return false;
		seenBars.add(bar.session);
	}
	const seenSplits = new Set<string>();
	for (const item of capture.splits) {
		if (!item || typeof item !== 'object') return false;
		const split = item as Record<string, unknown>;
		if (
			!isProviderSession(split.session) ||
			split.session < capture.from ||
			split.session > session ||
			seenSplits.has(split.session) ||
			typeof split.priceFactor !== 'number' ||
			!Number.isFinite(split.priceFactor) ||
			split.priceFactor <= 0
		)
			return false;
		seenSplits.add(split.session);
	}
	return true;
}

function discardInvalidOptionalOhl(value: UsUniverseRawCapture): UsUniverseRawCapture {
	return {
		...value,
		bars: value.bars.map((bar) => {
			const { open, high, low, ...closeBar } = bar;
			return typeof open === 'number' &&
				typeof high === 'number' &&
				typeof low === 'number' &&
				[open, high, low].every((price) => Number.isFinite(price) && price > 0) &&
				low <= Math.min(open, bar.close) &&
				high >= Math.max(open, bar.close)
				? bar
				: closeBar;
		})
	};
}

async function digest(bytes: Uint8Array) {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const result = await crypto.subtle.digest('SHA-256', copy.buffer);
	return Array.from(new Uint8Array(result), (part) => part.toString(16).padStart(2, '0')).join('');
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
			a.localeCompare(b)
		);
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
	}
	const encoded = JSON.stringify(value);
	if (encoded === undefined) throw new Error('Invalid US universe roster value');
	return encoded;
}

function validateListing(row: UsUniverseListing) {
	if (
		!row.symbol ||
		!row.name ||
		!row.identity ||
		!row.securityId ||
		(row.venue !== 'NYSE' && row.venue !== 'Nasdaq') ||
		(row.asset !== undefined && row.asset !== 'stock' && row.asset !== 'etf') ||
		(row.asset === 'etf' && (!row.etfVenue || row.etfVenue.length > 32))
	)
		throw new Error('Invalid US universe listing');
}

export class UsUniverseStore {
	private readonly db: D1Database;
	private readonly history: R2Bucket;

	constructor(db: D1Database, history: R2Bucket) {
		this.db = db;
		this.history = history;
	}

	/** Insert a job once. Subsequent runs must use the exact same frozen roster. */
	async ensureJob(session: string, roster: UsUniverseListing[], cutoff: string, now = Date.now()) {
		const sorted = [...roster].sort((a, b) => a.symbol.localeCompare(b.symbol));
		const seen = new Set<string>();
		for (const listing of sorted) {
			validateListing(listing);
			if (seen.has(listing.symbol)) throw new Error('Duplicate symbol in US universe roster');
			seen.add(listing.symbol);
		}
		const rosterHash = await digest(encoder.encode(stableJson(sorted)));
		const statements = [
			this.db
				.prepare(
					`INSERT INTO insights_us_universe_jobs
			(session_date,status,roster_sha256,expected_count,cutoff,created_at,updated_at)
			VALUES (?,'running',?,?,?,?,?) ON CONFLICT(session_date) DO NOTHING`
				)
				.bind(session, rosterHash, sorted.length, cutoff, now, now)
		];
		// Each bounded JSON payload is inserted in the same D1 transaction as the job row.
		// If any part fails, neither the job nor a partial roster becomes visible.
		for (let start = 0; start < sorted.length; start += 500) {
			const chunk = sorted.slice(start, start + 500);
			statements.push(
				this.db
					.prepare(
						`INSERT OR IGNORE INTO insights_us_universe_symbols
				(session_date,symbol,name,venue,identity,security_id,status,updated_at,asset,etf_venue)
				SELECT ?,json_extract(value,'$.symbol'),json_extract(value,'$.name'),json_extract(value,'$.venue'),
				json_extract(value,'$.identity'),json_extract(value,'$.securityId'),'queued',?
				,COALESCE(json_extract(value,'$.asset'),'stock'),json_extract(value,'$.etfVenue')
				FROM json_each(?) WHERE EXISTS (SELECT 1 FROM insights_us_universe_jobs
				WHERE session_date=? AND roster_sha256=?)`
					)
					.bind(session, now, JSON.stringify(chunk), session, rosterHash)
			);
		}
		await this.db.batch(statements);
		const existing = await this.db
			.prepare('SELECT roster_sha256 FROM insights_us_universe_jobs WHERE session_date=?')
			.bind(session)
			.first<{ roster_sha256: string }>();
		if (!existing || existing.roster_sha256 !== rosterHash)
			throw new Error('US universe roster changed for frozen session');
		const inserted = await this.db
			.prepare('SELECT COUNT(*) AS count FROM insights_us_universe_symbols WHERE session_date=?')
			.bind(session)
			.first<{ count: number }>();
		if ((inserted?.count ?? 0) !== sorted.length)
			throw new Error('US universe roster initialization is incomplete');
		if (sorted.length === 0) await this.refreshJob(session, now);
		return this.getJob(session);
	}

	/** Atomic lease claim; expired active rows can be reclaimed after worker loss. */
	async claimNext(session: string, ownerToken: string, now = Date.now(), leaseMs = 120_000) {
		return this.db
			.prepare(
				`UPDATE insights_us_universe_symbols SET status='active', attempts=attempts+1,
				claim_token=?, lease_until=?, updated_at=?, last_error_code=NULL
			WHERE session_date=? AND symbol=(
				SELECT symbol FROM (
					SELECT * FROM (
						SELECT symbol,attempts FROM insights_us_universe_symbols INDEXED BY insights_us_universe_queued_claim
						WHERE session_date=? AND status='queued' AND (retry_after IS NULL OR retry_after <= ?)
						ORDER BY attempts,symbol LIMIT 1
					)
					UNION ALL
					SELECT * FROM (
						SELECT symbol,attempts FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
						WHERE session_date=? AND status='active' AND lease_until < ?
						ORDER BY attempts,symbol LIMIT 1
					)
				) ORDER BY attempts,symbol LIMIT 1
			) AND ((status='queued' AND (retry_after IS NULL OR retry_after <= ?)) OR
			 (status='active' AND lease_until < ?))
			RETURNING symbol,name,venue,identity,security_id AS securityId,asset,etf_venue AS etfVenue,attempts`
			)
			.bind(ownerToken, now + leaseMs, now, session, session, now, session, now, now, now)
			.first<UsUniverseListing & { attempts: number }>();
	}

	async completeSymbol(
		session: string,
		ownerToken: string,
		symbol: string,
		input: {
			recentRows: Omit<UsUniverseRecentRow, keyof UsUniverseListing | 'hasData'> & {
				hasData?: boolean;
			};
			rawBytes: Uint8Array;
			hasData: boolean;
		},
		now = Date.now()
	) {
		const listing = await this.db
			.prepare(
				`SELECT name,venue,identity,security_id AS securityId,asset,etf_venue AS etfVenue FROM insights_us_universe_symbols
			WHERE session_date=? AND symbol=? AND status='active' AND claim_token=?`
			)
			.bind(session, symbol, ownerToken)
			.first<Omit<UsUniverseListing, 'symbol'>>();
		if (!listing) return false;
		return this.completeBatch(
			session,
			[
				{
					listing: { symbol, ...listing },
					token: ownerToken,
					...input
				}
			],
			now
		);
	}

	/** Store recent chart rows once per bounded batch; D1 keeps only compact listing metadata. */
	async completeBatch(session: string, items: UsUniverseCompletion[], now = Date.now()) {
		if (!items.length) return true;
		const symbols = new Set<string>();
		const captures: Array<{
			item: UsUniverseCompletion;
			objectKey: string;
			recent: UsUniverseRecentRow;
		}> = [];
		for (const item of items) {
			validateListing(item.listing);
			if (symbols.has(item.listing.symbol))
				throw new Error('Duplicate symbol in US completion batch');
			symbols.add(item.listing.symbol);
			const rawHash = await digest(item.rawBytes);
			const objectKey = `insights/us-universe/${session}/${encodeURIComponent(item.listing.symbol)}/${rawHash}.json.gz`;
			const recent: UsUniverseRecentRow = {
				...item.listing,
				hasData: item.hasData,
				bars: item.recentRows.bars,
				splits: item.recentRows.splits,
				high52Week: item.recentRows.high52Week ?? null
			};
			captures.push({ item, objectKey, recent });
		}
		// Orphaned immutable objects are harmless if the D1 lease check rejects this batch.
		for (let offset = 0; offset < captures.length; offset += 4) {
			await Promise.all(
				captures.slice(offset, offset + 4).map(async ({ item, objectKey }) =>
					this.history.put(objectKey, await compressUsCapture(item.rawBytes), {
						httpMetadata: { contentType: 'application/gzip' }
					})
				)
			);
		}
		const batchJson = stableJson(
			Object.fromEntries(captures.map(({ recent }) => [recent.symbol, recent]))
		);
		const batchId = await digest(encoder.encode(batchJson));
		const batchKey = `insights/us-universe-recent/${session}/${batchId}.json.gz`;
		await this.history.put(batchKey, await compressUsCapture(encoder.encode(batchJson)), {
			httpMetadata: { contentType: 'application/gzip' }
		});
		const completionJson = JSON.stringify(
			captures.map(({ item, objectKey }) => [
				item.listing.symbol,
				item.token,
				item.hasData ? 1 : 0,
				objectKey
			])
		);
		// Materialize the token-matched rows once. The uncorrelated count guards the
		// entire update, so a single stale token leaves every claim untouched.
		const [completed] = await this.db.batch([
			this.db
				.prepare(
					`WITH claimed AS MATERIALIZED (
						SELECT s.rowid AS id, json_extract(e.value,'$[2]') AS has_data,
							json_extract(e.value,'$[3]') AS object_key
						FROM json_each(?) e CROSS JOIN insights_us_universe_symbols s
						WHERE s.session_date=? AND s.symbol=json_extract(e.value,'$[0]')
							AND s.status='active' AND s.claim_token=json_extract(e.value,'$[1]')
					)
					UPDATE insights_us_universe_symbols AS s
					SET status='complete',has_data=claimed.has_data,raw_object_key=claimed.object_key,
						recent_json=NULL,recent_batch_id=?,claim_token=NULL,lease_until=NULL,updated_at=?
					FROM claimed
					WHERE s.rowid=claimed.id AND (SELECT COUNT(*) FROM claimed)=?`
				)
				.bind(completionJson, session, batchId, now, items.length),
			this.db
				.prepare(
					`INSERT OR IGNORE INTO insights_us_universe_recent_batches(session_date,batch_id,object_key,created_at)
					SELECT ?,?,?,? WHERE EXISTS (
						SELECT 1 FROM insights_us_universe_symbols
						WHERE session_date=? AND recent_batch_id=?
					)`
				)
				.bind(session, batchId, batchKey, now, session, batchId),
			this.jobRefreshStatement(session, now)
		]);
		return completed?.meta.changes === items.length;
	}

	async failSymbol(
		session: string,
		ownerToken: string,
		symbol: string,
		errorCode: string,
		retryable: boolean,
		now = Date.now()
	) {
		const fail = this.db
			.prepare(
				`UPDATE insights_us_universe_symbols SET status=?,last_error_code=?,claim_token=NULL,
			lease_until=NULL,retry_after=CASE WHEN ? THEN ? + MIN(3600000, 5000 * (1 << MIN(attempts,8))) ELSE NULL END,
			updated_at=? WHERE session_date=? AND symbol=? AND status='active' AND claim_token=?`
			)
			.bind(
				retryable ? 'queued' : 'failed',
				errorCode.slice(0, 64),
				retryable ? 1 : 0,
				now,
				now,
				session,
				symbol,
				ownerToken
			);
		await this.db.batch([fail, this.jobRefreshStatement(session, now)]);
	}

	async getProgress(session: string) {
		return this.getJob(session);
	}

	async setFx(session: string, fx: UsUniverseFx | null, now = Date.now()) {
		await this.db
			.prepare('UPDATE insights_us_universe_jobs SET fx_json=?,updated_at=? WHERE session_date=?')
			.bind(fx ? stableJson(fx) : null, now, session)
			.run();
	}

	async getFx(session: string): Promise<UsUniverseFx | null> {
		const row = await this.db
			.prepare('SELECT fx_json FROM insights_us_universe_jobs WHERE session_date=?')
			.bind(session)
			.first<{ fx_json: string | null }>();
		return row?.fx_json ? (JSON.parse(row.fx_json) as UsUniverseFx) : null;
	}

	/** Oldest not-yet-complete capture, including terminally failed work for retry. */
	async getOldestActiveSession(): Promise<string | null> {
		const row = await this.db
			.prepare(
				`SELECT session_date FROM insights_us_universe_jobs
			WHERE status IN ('running','failed') ORDER BY session_date LIMIT 1`
			)
			.first<{ session_date: string }>();
		return row?.session_date ?? null;
	}

	async getOldestActiveJob(): Promise<UsUniverseJob | null> {
		const session = await this.getOldestActiveSession();
		return session ? this.getJob(session) : null;
	}

	async getRoster(session: string): Promise<UsUniverseListing[]> {
		const result = await this.db
			.prepare(
				`SELECT symbol,name,venue,identity,security_id AS securityId,asset,etf_venue AS etfVenue
			FROM insights_us_universe_symbols WHERE session_date=? ORDER BY symbol`
			)
			.bind(session)
			.all<UsUniverseListing>();
		return result.results;
	}

	/** Read the immutable raw capture from a fully published prior session. */
	async readRawCapture(
		session: string,
		symbol: string,
		expectedSecurityId?: string
	): Promise<UsUniverseRawCapture | null> {
		const row = await this.db
			.prepare(
				`SELECT s.raw_object_key AS objectKey FROM insights_us_universe_symbols s
				JOIN insights_us_universe_jobs j ON j.session_date=s.session_date
				WHERE s.session_date=? AND s.symbol=? AND s.status='complete' AND j.status='complete'
				AND (? IS NULL OR s.security_id=?)`
			)
			.bind(session, symbol, expectedSecurityId ?? null, expectedSecurityId ?? null)
			.first<{ objectKey: string | null }>();
		if (!row) return null;
		if (!row.objectKey)
			throw new Error(`Completed US universe capture has no R2 key: ${session}/${symbol}`);
		return this.readCaptureObject(row.objectKey, session, symbol);
	}

	async readEtfSeed(
		securityId: string,
		session: string,
		strictlyBefore = false
	): Promise<UsUniverseRawCapture | null> {
		const row = await this.db
			.prepare(
				`SELECT session_date AS session,symbol,raw_object_key AS objectKey
				FROM insights_us_etf_backfill_symbols
				WHERE security_id=? AND status='complete' AND has_data=1 AND raw_object_key IS NOT NULL
				AND session_date<=? AND (?=0 OR session_date<?)
				ORDER BY session_date DESC LIMIT 1`
			)
			.bind(securityId, session, Number(strictlyBefore), session)
			.first<{ session: string; symbol: string; objectKey: string }>();
		return row ? this.readCaptureObject(row.objectKey, row.session, row.symbol) : null;
	}

	private async readCaptureObject(objectKey: string, session: string, symbol: string) {
		if (!isUsCaptureObjectKey(objectKey, session, symbol))
			throw new Error(`Invalid US universe R2 key: ${session}/${symbol}`);
		const object = await this.history.get(objectKey);
		if (!object) return null;
		let value: unknown;
		try {
			value = await readUsCaptureJson(object, objectKey);
		} catch {
			throw new Error(`Corrupt US universe raw capture: ${session}/${symbol}`);
		}
		if (!isRawCapture(value, session, symbol))
			throw new Error(`Invalid US universe raw capture: ${session}/${symbol}`);
		return discardInvalidOptionalOhl(value);
	}

	/** Read one verified raw capture per stable security with a single D1 query and
	 * bounded R2 concurrency. Intended for offline snapshot rebuilds and batch analysis. */
	async *iterateRawCaptureBatches(
		session: string,
		batchSize = 100,
		concurrency = 8
	): AsyncGenerator<Map<string, UsUniverseRawCapture>> {
		if (!isProviderSession(session)) throw new Error('Invalid US capture session');
		const refs = await this.db
			.prepare(
				`SELECT securityId,symbol,objectKey FROM (
				SELECT s.security_id AS securityId,s.symbol,s.raw_object_key AS objectKey,
				ROW_NUMBER() OVER (PARTITION BY s.security_id ORDER BY s.has_data DESC,s.symbol ASC) AS alias_rank
				FROM insights_us_universe_symbols s JOIN insights_us_universe_jobs j ON j.session_date=s.session_date
				WHERE s.session_date=? AND s.status='complete' AND s.raw_object_key IS NOT NULL AND j.status='complete'
				) WHERE alias_rank=1 ORDER BY securityId`
			)
			.bind(session)
			.all<{ securityId: string; symbol: string; objectKey: string }>();
		const size = Math.max(1, Math.min(500, Math.floor(batchSize) || 1));
		const parallelism = Math.max(1, Math.min(16, Math.floor(concurrency) || 1));
		for (let offset = 0; offset < refs.results.length; offset += size) {
			const batch = refs.results.slice(offset, offset + size);
			const captures = new Map<string, UsUniverseRawCapture>();
			let cursor = 0;
			const workers = Array.from({ length: Math.min(parallelism, batch.length) }, async () => {
				for (;;) {
					const ref = batch[cursor++];
					if (!ref) return;
					if (!isUsCaptureObjectKey(ref.objectKey, session, ref.symbol))
						throw new Error(`Invalid US universe R2 key: ${session}/${ref.symbol}`);
					const object = await this.history.get(ref.objectKey);
					if (!object) throw new Error(`Missing US universe R2 capture: ${session}/${ref.symbol}`);
					let value: unknown;
					try {
						value = await readUsCaptureJson(object, ref.objectKey);
					} catch {
						throw new Error(`Corrupt US universe raw capture: ${session}/${ref.symbol}`);
					}
					if (!isRawCapture(value, session, ref.symbol))
						throw new Error(`Invalid US universe raw capture: ${session}/${ref.symbol}`);
					captures.set(ref.securityId, discardInvalidOptionalOhl(value));
				}
			});
			await Promise.all(workers);
			yield captures;
		}
	}

	/**
	 * Read a long range from immutable dated captures. Each capture contains the
	 * trailing year at that session, so one anchor per year is enough to recover
	 * the complete series without loading every daily snapshot.
	 */
	async readHistoricalBars(
		securityId: string,
		from: string,
		to: string
	): Promise<UsUniverseHistory> {
		if (!securityId || !isProviderSession(from) || !isProviderSession(to) || from > to)
			throw new Error('Invalid US history range');
		const captures = await this.db
			.prepare(
				`SELECT session,symbol,objectKey FROM (
				SELECT s.session_date AS session,u.symbol,u.raw_object_key AS objectKey,
				ROW_NUMBER() OVER (PARTITION BY s.session_date ORDER BY u.has_data DESC,u.symbol ASC) AS alias_rank
				FROM insights_us_universe_symbols u
				JOIN insights_us_universe_jobs s ON s.session_date=u.session_date
				WHERE u.security_id=? AND u.status='complete' AND u.raw_object_key IS NOT NULL
				AND s.status='complete' AND s.session_date>=? AND s.session_date<=?
				) WHERE alias_rank=1 ORDER BY session`
			)
			.bind(securityId, from, addCalendarYear(to))
			.all<{ session: string; symbol: string; objectKey: string }>();
		const selected: (typeof captures.results)[number][] = [];
		let cursor = to;
		let upperBound: string | null = null;
		while (cursor >= from) {
			let anchor: (typeof captures.results)[number] | undefined;
			if (upperBound === null) {
				for (let index = captures.results.length - 1; index >= 0; index--) {
					if (captures.results[index]!.session <= cursor) {
						anchor = captures.results[index];
						break;
					}
				}
				const laterAnchor = captures.results.find(({ session }) => session > cursor);
				if (laterAnchor && addCalendarYearBack(laterAnchor.session) <= cursor) anchor = laterAnchor;
			} else {
				anchor = captures.results.find(({ session }) => session >= cursor && session < upperBound!);
				if (!anchor) {
					for (let index = captures.results.length - 1; index >= 0; index--) {
						if (captures.results[index]!.session < cursor) {
							anchor = captures.results[index];
							break;
						}
					}
				}
			}
			if (!anchor) break;
			selected.push(anchor);
			cursor = addCalendarYearBack(anchor.session);
			upperBound = anchor.session;
		}

		const bars = new Map<string, UsUniverseRawBar>();
		const splits = new Map<string, UsUniverseSplit>();
		let earliest: string | null = null;
		let latest: string | null = null;
		for (const anchor of selected) {
			if (!isUsCaptureObjectKey(anchor.objectKey, anchor.session, anchor.symbol))
				throw new Error(`Invalid US universe R2 key: ${anchor.session}/${anchor.symbol}`);
			const object = await this.history.get(anchor.objectKey);
			if (!object)
				throw new Error(`Missing US universe R2 capture: ${anchor.session}/${anchor.symbol}`);
			let value: unknown;
			try {
				value = await readUsCaptureJson(object, anchor.objectKey);
			} catch {
				throw new Error(`Corrupt US universe raw capture: ${anchor.session}/${anchor.symbol}`);
			}
			if (!isRawCapture(value, anchor.session, anchor.symbol))
				throw new Error(`Invalid US universe raw capture: ${anchor.session}/${anchor.symbol}`);
			for (const bar of discardInvalidOptionalOhl(value).bars) {
				if (bar.session >= from && bar.session <= to && !bars.has(bar.session))
					bars.set(bar.session, bar);
			}
			for (const split of value.splits) {
				if (split.session >= from && split.session <= to && !splits.has(split.session))
					splits.set(split.session, split);
			}
			if (earliest === null || value.from < earliest) earliest = value.from;
			if (latest === null || value.to > latest) latest = value.to;
		}
		if (earliest === null || earliest > from) {
			const seed = await this.readEtfSeed(securityId, addCalendarYear(to));
			if (seed && seed.from <= to && seed.to >= from) {
				for (const bar of seed.bars) {
					if (bar.session >= from && bar.session <= to && !bars.has(bar.session))
						bars.set(bar.session, bar);
				}
				for (const split of seed.splits) {
					if (split.session >= from && split.session <= to && !splits.has(split.session))
						splits.set(split.session, split);
				}
				earliest = earliest === null || seed.from < earliest ? seed.from : earliest;
				latest = latest === null || seed.to > latest ? seed.to : latest;
			}
		}
		return {
			bars: [...bars.values()].sort((a, b) => a.session.localeCompare(b.session)),
			splits: [...splits.values()].sort((a, b) => a.session.localeCompare(b.session)),
			from: earliest,
			to: latest
		};
	}

	/** Explicitly reopen terminal failures after an operator or caller decides to retry. */
	async retryFailed(session: string, now = Date.now()) {
		const retry = this.db
			.prepare(
				`UPDATE insights_us_universe_symbols SET status='queued',attempts=0,last_error_code=NULL,retry_after=NULL,updated_at=?
			WHERE session_date=? AND status='failed'`
			)
			.bind(now, session);
		await this.db.batch([retry, this.jobRefreshStatement(session, now)]);
	}

	async getJob(session: string): Promise<UsUniverseJob | null> {
		// The roster is frozen atomically. Probe a small prefix of completed rows
		// so polling a new job need not count the entire queue. Once the probe
		// fills, count the shrinking queue instead. All counts share one snapshot.
		const row = await this.db
			.prepare(
				`WITH progress AS MATERIALIZED (
					SELECT session_date AS session,status,cutoff,completed_at AS completedAt,expected_count AS expectedCount,
						CASE WHEN status='complete' THEN 0 ELSE (
							SELECT COUNT(*) FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
							WHERE session_date=?1 AND status='failed') END AS failedCount,
						CASE WHEN status='complete' THEN 0 ELSE (
							SELECT COUNT(*) FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
							WHERE session_date=?1 AND status='active') END AS activeCount,
						CASE WHEN status='complete' THEN 0 ELSE (
							SELECT COUNT(*) FROM (SELECT 1 FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
								WHERE session_date=?1 AND status='complete' LIMIT 128)) END AS completedPrefix
					FROM insights_us_universe_jobs WHERE session_date=?1
				)
				SELECT session,status,cutoff,completedAt,expectedCount,failedCount,activeCount,
					CASE WHEN status='complete' THEN 0
						WHEN completedPrefix<128 THEN expectedCount-failedCount-activeCount-completedPrefix
						ELSE (SELECT COUNT(*) FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
							WHERE session_date=?1 AND status='queued') END AS queuedCount
				FROM progress`
			)
			.bind(session)
			.first<Omit<UsUniverseJob, 'completeCount'>>();
		if (!row) return null;
		const completeCount = row.expectedCount - row.failedCount - row.activeCount - row.queuedCount;
		return { ...row, completeCount };
	}

	async listCompleteSessions(limit = 50, before?: string) {
		const pageSize = Math.min(maxPageSize, Math.max(1, Math.floor(limit)));
		return this.db
			.prepare(
				`SELECT session_date AS session,status,cutoff,completed_at AS completedAt,expected_count AS expectedCount
			FROM insights_us_universe_jobs WHERE status='complete' AND (? IS NULL OR session_date < ?) ORDER BY session_date DESC LIMIT ?`
			)
			.bind(before ?? null, before ?? null, pageSize)
			.all<{
				session: string;
				status: 'complete';
				cutoff: string;
				completedAt: number;
				expectedCount: number;
			}>();
	}

	/** Count quotes captured in the prior complete session for symbols still in today's roster. */
	async priorObservedCounts(
		session: string,
		previousSession: string
	): Promise<Record<'stock' | 'etf', number>> {
		const result = await this.db
			.prepare(
				`SELECT prior.asset AS asset,COUNT(*) AS count
				FROM insights_us_universe_symbols prior
				JOIN insights_us_universe_jobs prior_job ON prior_job.session_date=prior.session_date AND prior_job.status='complete'
				JOIN insights_us_universe_symbols current ON current.session_date=? AND current.symbol=prior.symbol AND current.asset=prior.asset
				WHERE prior.session_date=? AND prior.status='complete' AND prior.has_data=1
				GROUP BY prior.asset`
			)
			.bind(session, previousSession)
			.all<{ asset: 'stock' | 'etf'; count: number }>();
		const counts = { stock: 0, etf: 0 };
		for (const row of result.results) {
			if (row.asset === 'stock' || row.asset === 'etf') counts[row.asset] = row.count;
		}
		return counts;
	}

	async listRecentRows(
		session: string,
		afterSymbol: string | null = null,
		limit = 250,
		asset?: 'stock' | 'etf'
	) {
		const pageSize = Math.min(maxPageSize, Math.max(1, Math.floor(limit)));
		const result = await this.db
			.prepare(
				`SELECT symbol,has_data AS hasData,recent_json AS recentJson,recent_batch_id AS recentBatchId
				FROM insights_us_universe_symbols WHERE session_date=? AND status='complete'
				AND (? IS NULL OR symbol > ?) AND (? IS NULL OR asset=?) ORDER BY symbol LIMIT ?`
			)
			.bind(session, afterSymbol, afterSymbol, asset ?? null, asset ?? null, pageSize)
			.all<{
				symbol: string;
				hasData: number;
				recentJson: string | null;
				recentBatchId: string | null;
			}>();
		const indexed = result.results.filter(({ recentBatchId }) => recentBatchId);
		const batchIds = [...new Set(indexed.map(({ recentBatchId }) => recentBatchId!))];
		const batchObjects = new Map<string, Record<string, UsUniverseRecentRow>>();
		if (batchIds.length) {
			const refs = await this.db
				.prepare(
					`SELECT batch_id AS batchId,object_key AS objectKey FROM insights_us_universe_recent_batches
				WHERE session_date=? AND batch_id IN (SELECT value FROM json_each(?))`
				)
				.bind(session, JSON.stringify(batchIds))
				.all<{ batchId: string; objectKey: string }>();
			let cursor = 0;
			const workers = Array.from({ length: Math.min(4, refs.results.length) }, async () => {
				for (;;) {
					const ref = refs.results[cursor++];
					if (!ref) return;
					const object = await this.history.get(ref.objectKey);
					if (!object) throw new Error(`Missing US recent batch: ${session}/${ref.batchId}`);
					try {
						batchObjects.set(
							ref.batchId,
							(await readUsCaptureJson(object, ref.objectKey)) as Record<
								string,
								UsUniverseRecentRow
							>
						);
					} catch {
						throw new Error(`Corrupt US recent batch: ${session}/${ref.batchId}`);
					}
				}
			});
			await Promise.all(workers);
		}
		return result.results.map(({ recentJson, recentBatchId, hasData, ...row }) => {
			if (recentBatchId) {
				const hydrated = batchObjects.get(recentBatchId)?.[row.symbol];
				if (!hydrated) throw new Error(`Missing US recent row: ${session}/${row.symbol}`);
				return { ...hydrated, hasData: hasData === 1 };
			}
			if (!recentJson) throw new Error(`Missing legacy US recent row: ${session}/${row.symbol}`);
			return { ...(JSON.parse(recentJson) as UsUniverseRecentRow), hasData: hasData === 1 };
		});
	}

	/** Return saved ETF price history by stable company ID (`us:<securityId>`) or symbol. */
	async getLatestEtfByIdOrSymbol(
		idOrSymbol: string
	): Promise<{ row: UsUniverseRecentRow; session: string; cutoff: string } | null> {
		const value = idOrSymbol.trim();
		const match = /^us:(.+)$/i.exec(value);
		const securityId = match?.[1] ?? null;
		const symbol = securityId ? null : value.toUpperCase();
		const result = await this.db
			.prepare(
				`WITH captures AS (
				SELECT s.recent_json AS recentJson,s.recent_batch_id AS recentBatchId,s.session_date AS session,j.cutoff,s.security_id,s.symbol,0 AS priority
				FROM insights_us_universe_symbols s JOIN insights_us_universe_jobs j ON j.session_date=s.session_date
				WHERE s.asset='etf' AND s.status='complete' AND s.has_data=1 AND j.status='complete'
				UNION ALL
				SELECT s.recent_json,NULL,s.session_date,j.cutoff,s.security_id,s.symbol,1
				FROM insights_us_etf_backfill_symbols s JOIN insights_us_etf_backfill_jobs j ON j.session_date=s.session_date
				WHERE s.status='complete' AND s.has_data=1
			)
			SELECT recentJson,recentBatchId,session,cutoff,symbol FROM captures
			WHERE (? IS NULL OR security_id=?) AND (? IS NULL OR symbol=?)
			ORDER BY session DESC,priority,symbol LIMIT 1`
			)
			.bind(securityId, securityId, symbol, symbol)
			.first<{
				recentJson: string | null;
				recentBatchId: string | null;
				session: string;
				cutoff: string;
				symbol: string;
			}>();
		if (!result) return null;
		const row = await this.readRecentRow(
			result.session,
			result.symbol,
			result.recentBatchId,
			result.recentJson
		);
		if (row.asset !== 'etf' || !row.hasData || !Array.isArray(row.bars)) return null;
		return { row, session: result.session, cutoff: result.cutoff };
	}

	private async readRecentRow(
		session: string,
		symbol: string,
		batchId: string | null,
		recentJson: string | null
	) {
		if (!batchId) {
			if (!recentJson) throw new Error(`Missing legacy US recent row: ${session}/${symbol}`);
			return JSON.parse(recentJson) as UsUniverseRecentRow;
		}
		const ref = await this.db
			.prepare(
				`SELECT object_key AS objectKey FROM insights_us_universe_recent_batches WHERE session_date=? AND batch_id=?`
			)
			.bind(session, batchId)
			.first<{ objectKey: string }>();
		if (!ref) throw new Error(`Missing US recent batch index: ${session}/${batchId}`);
		const object = await this.history.get(ref.objectKey);
		if (!object) throw new Error(`Missing US recent batch: ${session}/${batchId}`);
		let rows: Record<string, UsUniverseRecentRow>;
		try {
			rows = (await readUsCaptureJson(object, ref.objectKey)) as Record<
				string,
				UsUniverseRecentRow
			>;
		} catch {
			throw new Error(`Corrupt US recent batch: ${session}/${batchId}`);
		}
		const row = rows[symbol];
		if (!row) throw new Error(`Missing US recent row: ${session}/${symbol}`);
		return row;
	}

	async hasEtfs(session: string): Promise<boolean> {
		const row = await this.db
			.prepare(
				`SELECT 1 AS found FROM insights_us_universe_symbols WHERE session_date=? AND asset='etf' LIMIT 1`
			)
			.bind(session)
			.first<{ found: number }>();
		return Boolean(row);
	}

	async listLatestEtfs(options: { query?: string; limit?: number; offset?: number } = {}): Promise<
		Array<{
			symbol: string;
			name: string;
			etfVenue: string | null;
			securityId: string;
			session: string;
			cutoff: string;
		}>
	> {
		const pageSize = Math.min(maxPageSize, Math.max(1, Math.floor(options.limit ?? 100)));
		const offset = Math.max(0, Math.floor(options.offset ?? 0));
		const query = options.query?.trim().toUpperCase() ?? '';
		const result = await this.db
			.prepare(
				`WITH captures AS (
				SELECT s.session_date AS session,j.cutoff,s.symbol,s.name,s.etf_venue AS etfVenue,s.security_id AS securityId,0 AS priority
				FROM insights_us_universe_symbols s JOIN insights_us_universe_jobs j ON j.session_date=s.session_date
				WHERE s.asset='etf' AND s.status='complete' AND s.has_data=1 AND j.status='complete'
				UNION ALL
				SELECT s.session_date,j.cutoff,s.symbol,s.name,s.etf_venue,s.security_id,1
				FROM insights_us_etf_backfill_symbols s JOIN insights_us_etf_backfill_jobs j ON j.session_date=s.session_date
				WHERE s.status='complete' AND s.has_data=1
			)
			SELECT symbol,name,etfVenue,securityId,session,cutoff FROM (
				SELECT *,ROW_NUMBER() OVER (PARTITION BY securityId ORDER BY session DESC,priority,symbol) AS rank FROM captures
			) WHERE rank=1 AND (?='' OR instr(upper(symbol),?)>0 OR instr(upper(name),?)>0)
			ORDER BY symbol LIMIT ? OFFSET ?`
			)
			.bind(query, query, query, pageSize, offset)
			.all<{
				symbol: string;
				name: string;
				etfVenue: string | null;
				securityId: string;
				session: string;
				cutoff: string;
			}>();
		return result.results;
	}

	private async refreshJob(session: string, now: number) {
		await this.jobRefreshStatement(session, now).run();
	}

	private jobRefreshStatement(session: string, now: number) {
		return this.db
			.prepare(
				`WITH next AS MATERIALIZED (
					SELECT CASE
						WHEN EXISTS(SELECT 1 FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
							WHERE session_date=?1 AND status IN ('queued','active')) THEN 'running'
						WHEN (SELECT COUNT(*) FROM insights_us_universe_symbols INDEXED BY insights_us_universe_claim
							WHERE session_date=?1 AND status='complete')=expected_count THEN 'complete'
						ELSE 'failed' END AS state
					FROM insights_us_universe_jobs WHERE session_date=?1
				)
				UPDATE insights_us_universe_jobs
				SET status=next.state, updated_at=?2,
					completed_at=CASE WHEN next.state='complete' THEN COALESCE(completed_at,?2) ELSE NULL END
				FROM next WHERE session_date=?1 AND status<>next.state`
			)
			.bind(session, now);
	}
}

function addCalendarYear(value: string) {
	const date = new Date(`${value}T00:00:00Z`);
	date.setUTCFullYear(date.getUTCFullYear() + 1);
	return date.toISOString().slice(0, 10);
}

function addCalendarYearBack(value: string) {
	const date = new Date(`${value}T00:00:00Z`);
	date.setUTCFullYear(date.getUTCFullYear() - 1);
	return date.toISOString().slice(0, 10);
}
