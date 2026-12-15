import { isProviderSession } from '@trendivis/providers';
import type {
	UsUniverseListing,
	UsUniverseRawCapture,
	UsUniverseRecentRow
} from './us-universe-store';

export type UsEtfBackfillJob = {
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

const encoder = new TextEncoder();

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
	if (encoded === undefined) throw new Error('Invalid US ETF backfill value');
	return encoded;
}

function validateListing(row: UsUniverseListing) {
	if (
		!row.symbol ||
		!row.name ||
		!row.identity ||
		!row.securityId ||
		row.asset !== 'etf' ||
		(row.venue !== 'NYSE' && row.venue !== 'Nasdaq') ||
		!row.etfVenue ||
		row.etfVenue.length > 32
	)
		throw new Error('Invalid US ETF backfill listing');
}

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
	for (const item of capture.bars) {
		if (!item || typeof item !== 'object') return false;
		const bar = item as Record<string, unknown>;
		if (
			!isProviderSession(bar.session) ||
			bar.session < capture.from ||
			bar.session > session ||
			typeof bar.close !== 'number' ||
			!Number.isFinite(bar.close) ||
			bar.close <= 0 ||
			typeof bar.volume !== 'number' ||
			!Number.isSafeInteger(bar.volume) ||
			bar.volume < 0
		)
			return false;
	}
	for (const item of capture.splits) {
		if (!item || typeof item !== 'object') return false;
		const split = item as Record<string, unknown>;
		if (
			!isProviderSession(split.session) ||
			split.session < capture.from ||
			split.session > session ||
			typeof split.priceFactor !== 'number' ||
			!Number.isFinite(split.priceFactor) ||
			split.priceFactor <= 0
		)
			return false;
	}
	return true;
}

export class UsEtfBackfillStore {
	private readonly db: D1Database;
	private readonly history: R2Bucket;

	constructor(db: D1Database, history: R2Bucket) {
		this.db = db;
		this.history = history;
	}

	/** Freeze a daily ETF roster once; subsequent invocations keep the same jobs. */
	async ensureJob(session: string, roster: UsUniverseListing[], cutoff: string, now = Date.now()) {
		if (!isProviderSession(session)) throw new Error('Invalid US ETF backfill session');
		const sorted = [...roster].sort((a, b) => a.securityId.localeCompare(b.securityId));
		const seen = new Set<string>();
		for (const listing of sorted) {
			validateListing(listing);
			if (seen.has(listing.securityId)) throw new Error('Duplicate security ID in US ETF roster');
			seen.add(listing.securityId);
		}
		const rosterHash = await digest(encoder.encode(stableJson(sorted)));
		const statements = [
			this.db
				.prepare(
					`INSERT INTO insights_us_etf_backfill_jobs
					(session_date,status,roster_sha256,expected_count,cutoff,created_at,updated_at)
					VALUES (?,'running',?,?,?,?,?) ON CONFLICT(session_date) DO NOTHING`
				)
				.bind(session, rosterHash, sorted.length, cutoff, now, now)
		];
		for (let start = 0; start < sorted.length; start += 400) {
			statements.push(
				this.db
					.prepare(
						`INSERT OR IGNORE INTO insights_us_etf_backfill_symbols
						(session_date,symbol,name,venue,etf_venue,identity,security_id,status,updated_at)
						SELECT ?,json_extract(value,'$.symbol'),json_extract(value,'$.name'),json_extract(value,'$.venue'),
						json_extract(value,'$.etfVenue'),json_extract(value,'$.identity'),json_extract(value,'$.securityId'),'queued',?
						FROM json_each(?) WHERE EXISTS (SELECT 1 FROM insights_us_etf_backfill_jobs
						WHERE session_date=? AND roster_sha256=?)`
					)
					.bind(session, now, JSON.stringify(sorted.slice(start, start + 400)), session, rosterHash)
			);
		}
		await this.db.batch(statements);
		const existing = await this.db
			.prepare('SELECT roster_sha256 FROM insights_us_etf_backfill_jobs WHERE session_date=?')
			.bind(session)
			.first<{ roster_sha256: string }>();
		if (!existing || existing.roster_sha256 !== rosterHash)
			throw new Error('US ETF backfill roster changed for frozen session');
		const count = await this.db
			.prepare(
				'SELECT COUNT(*) AS count FROM insights_us_etf_backfill_symbols WHERE session_date=?'
			)
			.bind(session)
			.first<{ count: number }>();
		if ((count?.count ?? 0) !== sorted.length)
			throw new Error('US ETF backfill roster initialization is incomplete');
		if (sorted.length === 0) await this.refreshJob(session, now);
		return this.getJob(session);
	}

	async getLatestJob(): Promise<UsEtfBackfillJob | null> {
		const row = await this.db
			.prepare(
				'SELECT session_date AS session FROM insights_us_etf_backfill_jobs ORDER BY session_date DESC LIMIT 1'
			)
			.first<{ session: string }>();
		return row ? this.getJob(row.session) : null;
	}

	async getJob(session: string): Promise<UsEtfBackfillJob | null> {
		return this.db
			.prepare(
				`SELECT j.session_date AS session,j.status,j.cutoff,j.completed_at AS completedAt,j.expected_count AS expectedCount,
				COALESCE(SUM(CASE WHEN s.status='complete' THEN 1 ELSE 0 END),0) AS completeCount,
				COALESCE(SUM(CASE WHEN s.status='failed' THEN 1 ELSE 0 END),0) AS failedCount,
				COALESCE(SUM(CASE WHEN s.status='active' THEN 1 ELSE 0 END),0) AS activeCount,
				COALESCE(SUM(CASE WHEN s.status='queued' THEN 1 ELSE 0 END),0) AS queuedCount
				FROM insights_us_etf_backfill_jobs j LEFT JOIN insights_us_etf_backfill_symbols s ON s.session_date=j.session_date
				WHERE j.session_date=? GROUP BY j.session_date`
			)
			.bind(session)
			.first<UsEtfBackfillJob>();
	}

	async claimNext(session: string, ownerToken: string, now = Date.now(), leaseMs = 120_000) {
		return this.db
			.prepare(
				`UPDATE insights_us_etf_backfill_symbols SET status='active',attempts=attempts+1,claim_token=?,
				lease_until=?,updated_at=?,last_error_code=NULL
				WHERE session_date=? AND security_id=(SELECT security_id FROM insights_us_etf_backfill_symbols
				WHERE session_date=? AND ((status='queued' AND (retry_after IS NULL OR retry_after<=?)) OR (status='active' AND lease_until<?))
				ORDER BY attempts,security_id LIMIT 1)
				AND ((status='queued' AND (retry_after IS NULL OR retry_after<=?)) OR (status='active' AND lease_until<?))
				RETURNING symbol,name,venue,etf_venue AS etfVenue,identity,security_id AS securityId,'etf' AS asset,attempts`
			)
			.bind(ownerToken, now + leaseMs, now, session, session, now, now, now, now)
			.first<UsUniverseListing & { attempts: number }>();
	}

	async completeSymbol(
		session: string,
		ownerToken: string,
		securityId: string,
		input: {
			recentRows: Pick<UsUniverseRecentRow, 'bars' | 'splits' | 'high52Week'>;
			rawBytes: Uint8Array;
			hasData: boolean;
		},
		now = Date.now()
	) {
		const listing = await this.db
			.prepare(
				`SELECT symbol,name,venue,etf_venue AS etfVenue,identity,security_id AS securityId,'etf' AS asset
				FROM insights_us_etf_backfill_symbols WHERE session_date=? AND security_id=? AND status='active' AND claim_token=?`
			)
			.bind(session, securityId, ownerToken)
			.first<UsUniverseListing>();
		if (!listing) return false;
		let parsed: unknown;
		try {
			parsed = JSON.parse(new TextDecoder().decode(input.rawBytes));
		} catch {
			throw new Error(`Corrupt US ETF raw capture: ${session}/${listing.symbol}`);
		}
		if (!isRawCapture(parsed, session, listing.symbol))
			throw new Error(`Invalid US ETF raw capture: ${session}/${listing.symbol}`);
		const rawHash = await digest(input.rawBytes);
		const objectKey = `insights/us-universe/${session}/${encodeURIComponent(listing.symbol)}/${rawHash}.json`;
		await this.history.put(objectKey, input.rawBytes, {
			httpMetadata: { contentType: 'application/json' }
		});
		const recent: UsUniverseRecentRow = {
			...listing,
			hasData: input.hasData,
			bars: input.recentRows.bars,
			splits: input.recentRows.splits,
			high52Week: input.recentRows.high52Week ?? null
		};
		const result = await this.db
			.prepare(
				`UPDATE insights_us_etf_backfill_symbols SET status='complete',has_data=?,raw_object_key=?,recent_json=?,
				claim_token=NULL,lease_until=NULL,updated_at=? WHERE session_date=? AND security_id=? AND status='active' AND claim_token=?`
			)
			.bind(
				input.hasData ? 1 : 0,
				objectKey,
				stableJson(recent),
				now,
				session,
				securityId,
				ownerToken
			)
			.run();
		await this.refreshJob(session, now);
		return result.meta.changes > 0;
	}

	async failSymbol(
		session: string,
		ownerToken: string,
		securityId: string,
		errorCode: string,
		retryable: boolean,
		now = Date.now()
	) {
		await this.db
			.prepare(
				`UPDATE insights_us_etf_backfill_symbols SET status=?,last_error_code=?,claim_token=NULL,lease_until=NULL,
				retry_after=CASE WHEN ? THEN ? + MIN(3600000,5000 * (1 << MIN(attempts,8))) ELSE NULL END,updated_at=?
				WHERE session_date=? AND security_id=? AND status='active' AND claim_token=?`
			)
			.bind(
				retryable ? 'queued' : 'failed',
				errorCode.slice(0, 64),
				retryable ? 1 : 0,
				now,
				now,
				session,
				securityId,
				ownerToken
			)
			.run();
		await this.refreshJob(session, now);
	}

	async retryFailed(session: string, now = Date.now()) {
		await this.db
			.prepare(
				`UPDATE insights_us_etf_backfill_symbols SET status='queued',attempts=0,last_error_code=NULL,retry_after=NULL,updated_at=?
				WHERE session_date=? AND status='failed'`
			)
			.bind(now, session)
			.run();
		await this.refreshJob(session, now);
	}

	private async refreshJob(session: string, now: number) {
		await this.db
			.prepare(
				`UPDATE insights_us_etf_backfill_jobs SET
				status=CASE WHEN (SELECT COUNT(*) FROM insights_us_etf_backfill_symbols WHERE session_date=? AND status='complete')=expected_count THEN 'complete'
				WHEN EXISTS(SELECT 1 FROM insights_us_etf_backfill_symbols WHERE session_date=? AND status IN ('queued','active')) THEN 'running' ELSE 'failed' END,
				completed_at=CASE WHEN (SELECT COUNT(*) FROM insights_us_etf_backfill_symbols WHERE session_date=? AND status='complete')=expected_count THEN ? ELSE NULL END,
				updated_at=? WHERE session_date=?`
			)
			.bind(session, session, session, now, now, session)
			.run();
	}
}
