import { isProviderSession } from '@trendivis/providers';

export type MarketIndexProvider = 'eodhd' | 'jquants';
export type MarketIndexRow = {
	code: string;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number;
};
export type MarketIndexLatest = { date: string; rows: MarketIndexRow[] };

const leaseMs = 2 * 60_000;
const maxRows = 20_000;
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
