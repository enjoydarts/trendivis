import { isProviderSession } from '@trendivis/providers';

export type MarketIndexProvider = 'eodhd' | 'jquants';
export type MarketIndexMonthArchive = {
	date: string;
	completedAt: string;
	row: MarketIndexRow;
};
export type MarketIndexMonthVersion = { captureCount: number; maxDate: string | null };
export type MarketIndexRow = {
	code: string;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number;
};
export type MarketIndexLatest = { date: string; rows: MarketIndexRow[] };
export type MarketIndexBar = MarketIndexRow & { session: string; availableAt: string };
export type MarketIndexSeries = { bars: MarketIndexBar[]; lastObservedAt: string };

interface MarketIndexCapturePointer {
	date: string;
	object_key: string | null;
	row_count: number;
	completed_at: number;
}

interface SeriesCacheEntry {
	session: string;
	completedAt: string;
	row: MarketIndexRow;
}

interface SeriesCache {
	version: 1;
	revision: string;
	entries: SeriesCacheEntry[];
}

const leaseMs = 2 * 60_000;
const maxRows = 20_000;
const maxSeriesCaptures = 400;
const seriesCachePrefix = 'market-index-series/v1';
const codePattern = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

function validProvider(value: unknown): value is MarketIndexProvider {
	return value === 'eodhd' || value === 'jquants';
}

function validateRows(rows: readonly MarketIndexRow[]) {
	if (rows.length > maxRows) throw new Error('Too many rows in market index capture');
	const seen = new Set<string>();
	if (rows.length === 0) throw new Error('Empty market index capture');
	for (const row of rows) {
		if (
			!row ||
			typeof row !== 'object' ||
			typeof row.code !== 'string' ||
			!codePattern.test(row.code) ||
			seen.has(row.code)
		)
			throw new Error('Invalid or duplicate market index code');
		seen.add(row.code);
		if (typeof row.close !== 'number' || !Number.isFinite(row.close))
			throw new Error('Invalid market index close');
		for (const value of [row.open, row.high, row.low]) {
			if (value !== null && (typeof value !== 'number' || !Number.isFinite(value)))
				throw new Error('Invalid market index OHLC');
		}
	}
}

function validDate(date: string) {
	return isProviderSession(date);
}

function canonicalCode(provider: MarketIndexProvider, value: string): string {
	const code = provider === 'eodhd' ? value.replace(/\.INDX$/, '') : value;
	if (!codePattern.test(code)) throw new Error('Invalid market index code');
	return code;
}

function indexShard(provider: MarketIndexProvider, code: string): string {
	const value = canonicalCode(provider, code);
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (((hash >>> 0) % 32) >>> 0).toString(16).padStart(2, '0');
}

export function canonicalMarketIndexCode(provider: MarketIndexProvider, value: string): string {
	return canonicalCode(provider, value);
}

export function marketIndexPreparedShard(provider: MarketIndexProvider, code: string): string {
	return indexShard(provider, code);
}

function isoMonthStart(date: string): string {
	return `${date.slice(0, 7)}-01`;
}

function oneYearBefore(date: string): string {
	const value = new Date(`${date}T00:00:00.000Z`);
	const month = value.getUTCMonth();
	value.setUTCFullYear(value.getUTCFullYear() - 1);
	if (value.getUTCMonth() !== month) value.setUTCDate(0);
	return value.toISOString().slice(0, 10);
}

function sourceRevision(captures: readonly MarketIndexCapturePointer[]): string {
	return `${captures.length}:${captures.at(-1)?.date ?? 'none'}`;
}

function validCacheEntry(
	value: unknown,
	month: string,
	provider: MarketIndexProvider
): value is SeriesCacheEntry {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	if (
		typeof entry.session !== 'string' ||
		!validDate(entry.session) ||
		entry.session.slice(0, 7) !== month ||
		typeof entry.completedAt !== 'string' ||
		!Number.isFinite(Date.parse(entry.completedAt)) ||
		!entry.row ||
		typeof entry.row !== 'object' ||
		Array.isArray(entry.row)
	)
		return false;
	try {
		validateRows([entry.row as MarketIndexRow]);
		canonicalCode(provider, (entry.row as MarketIndexRow).code);
		return true;
	} catch {
		return false;
	}
}

async function inBatches<T, U>(
	items: readonly T[],
	concurrency: number,
	map: (item: T) => Promise<U>
): Promise<U[]> {
	const results: U[] = [];
	for (let offset = 0; offset < items.length; offset += concurrency) {
		results.push(...(await Promise.all(items.slice(offset, offset + concurrency).map(map))));
	}
	return results;
}

export class MarketIndexStore {
	private readonly db: D1Database;
	private readonly bucket: R2Bucket;
	private readonly leaseDuration: number;

	constructor(db: D1Database, bucket: R2Bucket, options: { leaseMs?: number } = {}) {
		this.db = db;
		this.bucket = bucket;
		this.leaseDuration = options.leaseMs ?? leaseMs;
		if (!Number.isSafeInteger(this.leaseDuration) || this.leaseDuration <= 0)
			throw new RangeError('Invalid market index capture lease');
	}

	async completed(provider: MarketIndexProvider, date: string): Promise<boolean> {
		const result = await this.db
			.prepare(
				"SELECT 1 FROM market_index_captures WHERE provider=? AND date=? AND status='complete'"
			)
			.bind(provider, date)
			.first();
		return result !== null;
	}

	async claim(
		provider: MarketIndexProvider,
		date: string,
		now = Date.now()
	): Promise<string | null> {
		if (!validProvider(provider) || !validDate(date) || !Number.isSafeInteger(now) || now < 0)
			throw new Error('Invalid market index capture claim');
		const token = crypto.randomUUID();
		const result = await this.db
			.prepare(
				`INSERT INTO market_index_captures
				(provider,date,status,retry_at,lease_token,lease_expires_at,updated_at)
				VALUES (?,?,'running',0,?,?,?)
				ON CONFLICT(provider,date) DO UPDATE SET status='running',retry_at=0,
				lease_token=excluded.lease_token,lease_expires_at=excluded.lease_expires_at,updated_at=excluded.updated_at
				WHERE market_index_captures.status!='complete'
				AND market_index_captures.retry_at<=?
				AND (market_index_captures.status!='running' OR market_index_captures.lease_expires_at<=?)`
			)
			.bind(provider, date, token, now + this.leaseDuration, now, now, now)
			.run();
		return result.meta.changes === 1 ? token : null;
	}

	async save(
		provider: MarketIndexProvider,
		date: string,
		token: string,
		rows: readonly MarketIndexRow[],
		now = Date.now()
	): Promise<boolean> {
		if (
			!validProvider(provider) ||
			!validDate(date) ||
			!token ||
			!Number.isSafeInteger(now) ||
			now < 0
		)
			throw new Error('Invalid market index capture');
		validateRows(rows);
		const body = JSON.stringify({ date, rows });
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
		const contentHash = Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, '0')
		).join('');
		// Immutable keys fence duplicate or stale saves from replacing a published archive.
		// A failed lease-token CAS can leave an unreferenced object for lifecycle cleanup.
		const objectKey = `market-index-captures/${provider}/${date}/${token}-${contentHash}.json`;
		await this.bucket.put(objectKey, body, {
			httpMetadata: { contentType: 'application/json' }
		});
		const result = await this.db
			.prepare(
				`UPDATE market_index_captures SET status='complete',lease_token=NULL,lease_expires_at=NULL,
				object_key=?,row_count=?,completed_at=?,updated_at=?
				WHERE provider=? AND date=? AND status='running' AND lease_token=? AND lease_expires_at>?`
			)
			.bind(objectKey, rows.length, now, now, provider, date, token, now)
			.run();
		return result.meta.changes === 1;
	}

	async defer(
		provider: MarketIndexProvider,
		date: string,
		token: string,
		retryAt: number,
		now = Date.now()
	) {
		if (
			!validProvider(provider) ||
			!validDate(date) ||
			!token ||
			!Number.isSafeInteger(retryAt) ||
			retryAt < 0 ||
			!Number.isSafeInteger(now) ||
			now < 0
		)
			throw new Error('Invalid market index capture retry');
		await this.db
			.prepare(
				`UPDATE market_index_captures SET status='queued',retry_at=?,lease_token=NULL,
				lease_expires_at=NULL,updated_at=?
				WHERE provider=? AND date=? AND status='running' AND lease_token=? AND lease_expires_at>?`
			)
			.bind(retryAt, now, provider, date, token, now)
			.run();
	}

	async readLatest(provider: MarketIndexProvider): Promise<MarketIndexLatest | null> {
		if (!validProvider(provider)) throw new Error('Invalid market index provider');
		const capture = await this.db
			.prepare(
				`SELECT date,object_key,row_count
				FROM market_index_captures WHERE provider=? AND status='complete'
				ORDER BY date DESC LIMIT 1`
			)
			.bind(provider)
			.first<{ date: string; object_key: string | null; row_count: number }>();
		if (!capture) return null;
		return this.readCapture(capture);
	}

	/** Reads a small, latest-first window for a fast first chart paint. */
	async readSeriesPreview(
		provider: MarketIndexProvider,
		codeInput: string,
		through?: string
	): Promise<MarketIndexSeries | null> {
		if (!validProvider(provider)) throw new Error('Invalid market index provider');
		const code = canonicalCode(provider, codeInput);
		if (through !== undefined && !validDate(through)) throw new Error('Invalid market index date');

		const query =
			through === undefined
				? this.db
						.prepare(
							`SELECT date,object_key,row_count,completed_at
						FROM market_index_captures
						WHERE provider=? AND status='complete'
						ORDER BY date DESC LIMIT 5`
						)
						.bind(provider)
				: this.db
						.prepare(
							`SELECT date,object_key,row_count,completed_at
						FROM market_index_captures
						WHERE provider=? AND status='complete' AND date<=?
						ORDER BY date DESC LIMIT 5`
						)
						.bind(provider, through);
		const { results } = await query.all<MarketIndexCapturePointer>();
		if (!results.length) return null;

		const captures = results.reverse();
		const daily = await Promise.all(
			captures.map(async (capture) => {
				if (
					!validDate(capture.date) ||
					!Number.isSafeInteger(capture.completed_at) ||
					capture.completed_at < 0
				)
					throw new Error('Invalid market index capture pointer');
				const archive = await this.readCapture(capture);
				const completedAt = new Date(capture.completed_at).toISOString();
				return archive.rows
					.filter((row) => canonicalCode(provider, row.code) === code)
					.map((row) => ({ session: capture.date, completedAt, row }));
			})
		);
		const matching = new Map<string, SeriesCacheEntry>();
		for (const entry of daily.flat()) {
			const existing = matching.get(entry.session);
			if (!existing || entry.row.code === code) matching.set(entry.session, entry);
		}
		const selected = [...matching.values()].sort((left, right) =>
			left.session.localeCompare(right.session)
		);
		if (!selected.length) return null;
		return {
			bars: selected.map(({ session, completedAt, row }) => ({
				session,
				...row,
				code,
				availableAt: completedAt
			})),
			lastObservedAt: selected.at(-1)!.completedAt
		};
	}

	/** Reads up to one year of a single code, reusing monthly per-shard R2 artifacts. */
	async readSeries(
		provider: MarketIndexProvider,
		codeInput: string,
		through?: string
	): Promise<MarketIndexSeries | null> {
		if (!validProvider(provider)) throw new Error('Invalid market index provider');
		const code = canonicalCode(provider, codeInput);
		if (through !== undefined && !validDate(through)) throw new Error('Invalid market index date');

		let endDate = through;
		if (endDate === undefined) {
			const latest = await this.db
				.prepare(
					`SELECT date FROM market_index_captures
					WHERE provider=? AND status='complete' ORDER BY date DESC LIMIT 1`
				)
				.bind(provider)
				.first<{ date: string }>();
			if (!latest) return null;
			if (!validDate(latest.date)) throw new Error('Invalid latest market index capture date');
			endDate = latest.date;
		}
		const startDate = oneYearBefore(endDate);
		const rangeStart = isoMonthStart(startDate);
		// A lexical day 31 upper bound includes the entire last month without rolling year 9999.
		const rangeEnd = `${endDate.slice(0, 7)}-31`;
		const { results: capturesDesc } = await this.db
			.prepare(
				`SELECT date,object_key,row_count,completed_at
				FROM market_index_captures
				WHERE provider=? AND status='complete' AND date BETWEEN ? AND ?
				ORDER BY date DESC LIMIT ?`
			)
			.bind(provider, rangeStart, rangeEnd, maxSeriesCaptures)
			.all<MarketIndexCapturePointer>();
		if (!capturesDesc.length) return null;
		const captures = capturesDesc.reverse();
		const months = new Map<string, MarketIndexCapturePointer[]>();
		for (const capture of captures) {
			if (
				!validDate(capture.date) ||
				capture.date < rangeStart ||
				capture.date > rangeEnd ||
				!Number.isSafeInteger(capture.completed_at) ||
				capture.completed_at < 0
			) {
				throw new Error('Invalid market index capture pointer');
			}
			const month = capture.date.slice(0, 7);
			const monthCaptures = months.get(month) ?? [];
			monthCaptures.push(capture);
			months.set(month, monthCaptures);
		}

		const shard = indexShard(provider, code);
		const entries: SeriesCacheEntry[] = [];
		for (const [month, monthCaptures] of months) {
			entries.push(...(await this.readSeriesMonth(provider, month, shard, monthCaptures)));
		}

		const matching = new Map<string, SeriesCacheEntry>();
		for (const entry of entries) {
			if (entry.session < startDate || entry.session > endDate) continue;
			const canonical = canonicalCode(provider, entry.row.code);
			if (canonical !== code) continue;
			const existing = matching.get(entry.session);
			if (!existing || entry.row.code === code) matching.set(entry.session, entry);
		}
		const selected = [...matching.values()].sort((left, right) =>
			left.session.localeCompare(right.session)
		);
		if (!selected.length) return null;
		return {
			bars: selected.map(({ session, completedAt, row }) => ({
				session,
				...row,
				code,
				availableAt: completedAt
			})),
			lastObservedAt: selected.at(-1)!.completedAt
		};
	}

	/** Reads one code from an exact completed capture with its availability timestamp. */
	async readBar(
		provider: MarketIndexProvider,
		codeInput: string,
		date: string
	): Promise<MarketIndexBar | null> {
		if (!validProvider(provider)) throw new Error('Invalid market index provider');
		const code = canonicalCode(provider, codeInput);
		if (!validDate(date)) throw new Error('Invalid market index date');
		const capture = await this.db
			.prepare(
				`SELECT date,object_key,row_count,completed_at FROM market_index_captures
				WHERE provider=? AND date=? AND status='complete'`
			)
			.bind(provider, date)
			.first<MarketIndexCapturePointer>();
		if (!capture) return null;
		if (!Number.isSafeInteger(capture.completed_at) || capture.completed_at < 0)
			throw new Error('Invalid market index capture pointer');
		const archive = await this.readCapture(capture);
		const row =
			archive.rows.find((entry) => entry.code === code) ??
			archive.rows.find((entry) => canonicalCode(provider, entry.code) === code);
		return row
			? {
					session: date,
					...row,
					code,
					availableAt: new Date(capture.completed_at).toISOString()
				}
			: null;
	}

	/** Reads all captures in one calendar month, loading each canonical R2 archive once. */
	async readMonth(
		provider: MarketIndexProvider,
		month: string
	): Promise<{ revision: string; bars: MarketIndexMonthArchive[] }> {
		if (!validProvider(provider) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
			throw new Error('Invalid market index month');
		const { results } = await this.db
			.prepare(
				`SELECT date,object_key,row_count,completed_at FROM market_index_captures
				WHERE provider=? AND status='complete' AND date BETWEEN ? AND ?
				ORDER BY date ASC LIMIT ?`
			)
			.bind(provider, `${month}-01`, `${month}-31`, maxSeriesCaptures)
			.all<MarketIndexCapturePointer>();
		if (!results.length) return { revision: '0:none', bars: [] };
		const captures = results.map((capture) => {
			if (
				!validDate(capture.date) ||
				capture.date.slice(0, 7) !== month ||
				!Number.isSafeInteger(capture.completed_at) ||
				capture.completed_at < 0
			)
				throw new Error('Invalid market index capture pointer');
			return capture;
		});
		const batches = await inBatches(captures, 5, async (capture) => {
			const archive = await this.readCapture(capture);
			const completedAt = new Date(capture.completed_at).toISOString();
			return archive.rows.map((row) => ({ date: capture.date, completedAt, row }));
		});
		return {
			revision: sourceRevision(captures),
			bars: batches.flat()
		};
	}

	async monthVersion(
		provider: MarketIndexProvider,
		month: string
	): Promise<MarketIndexMonthVersion> {
		if (!validProvider(provider) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
			throw new Error('Invalid market index month');
		const row = await this.db
			.prepare(
				`SELECT COUNT(*) AS captureCount,MAX(date) AS maxDate
				FROM market_index_captures
				WHERE provider=? AND status='complete' AND date BETWEEN ? AND ?`
			)
			.bind(provider, `${month}-01`, `${month}-31`)
			.first<{ captureCount: number; maxDate: string | null }>();
		if (!row || !Number.isSafeInteger(row.captureCount) || row.captureCount < 0)
			throw new Error('Invalid market index month version');
		if (row.maxDate !== null && (!validDate(row.maxDate) || row.maxDate.slice(0, 7) !== month))
			throw new Error('Invalid market index month version');
		return row;
	}

	private async readSeriesMonth(
		provider: MarketIndexProvider,
		month: string,
		shard: string,
		captures: readonly MarketIndexCapturePointer[]
	): Promise<SeriesCacheEntry[]> {
		const revision = sourceRevision(captures);
		const key = `${seriesCachePrefix}/${provider}/${month}/${shard}.json`;
		let cachedObject: R2ObjectBody | null = null;
		try {
			cachedObject = await this.bucket.get(key);
			if (cachedObject) {
				const payload: unknown = await cachedObject.json();
				if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
					const value = payload as Partial<SeriesCache>;
					if (
						value.version === 1 &&
						value.revision === revision &&
						Array.isArray(value.entries) &&
						value.entries.every(
							(entry) =>
								validCacheEntry(entry, month, provider) &&
								indexShard(provider, entry.row.code) === shard
						)
					) {
						return value.entries;
					}
				}
			}
		} catch {
			// A cache miss or bad cache must not prevent reading the canonical capture archive.
		}

		const entries = await inBatches(captures, 5, async (capture) => {
			const archive = await this.readCapture(capture);
			const completedAt = new Date(capture.completed_at).toISOString();
			return archive.rows
				.filter((row) => indexShard(provider, row.code) === shard)
				.map((row) => ({ session: capture.date, completedAt, row }));
		});
		const normalizedEntries = entries
			.flat()
			.sort(
				(left, right) =>
					left.session.localeCompare(right.session) || left.row.code.localeCompare(right.row.code)
			);
		try {
			await this.bucket.put(
				key,
				JSON.stringify({ version: 1, revision, entries: normalizedEntries } satisfies SeriesCache),
				{
					onlyIf: cachedObject ? { etagMatches: cachedObject.etag } : { etagDoesNotMatch: '*' },
					httpMetadata: { contentType: 'application/json' }
				}
			);
		} catch {
			// Cache writes are optional; return the canonical result even if R2 is read-only.
		}
		return normalizedEntries;
	}

	async read(provider: MarketIndexProvider, date: string): Promise<MarketIndexLatest | null> {
		if (!validProvider(provider) || !validDate(date))
			throw new Error('Invalid market index capture key');
		const capture = await this.db
			.prepare(
				`SELECT date,object_key,row_count FROM market_index_captures
				WHERE provider=? AND date=? AND status='complete'`
			)
			.bind(provider, date)
			.first<{ date: string; object_key: string | null; row_count: number }>();
		if (!capture) return null;
		return this.readCapture(capture);
	}

	private async readCapture(capture: {
		date: string;
		object_key: string | null;
		row_count: number;
	}) {
		if (!capture.object_key)
			throw new Error('Completed market index capture has no archive pointer');
		const object = await this.bucket.get(capture.object_key);
		if (!object) throw new Error('Market index capture archive is missing');
		const payload: unknown = await object.json();
		if (!payload || typeof payload !== 'object') throw new Error('Invalid market index archive');
		const value = payload as Record<string, unknown>;
		if (value.date !== capture.date || !Array.isArray(value.rows))
			throw new Error('Market index archive does not match its D1 pointer');
		validateRows(value.rows as MarketIndexRow[]);
		if (value.rows.length !== capture.row_count)
			throw new Error('Market index archive row count mismatch');
		return { date: capture.date, rows: value.rows as MarketIndexRow[] };
	}
}
