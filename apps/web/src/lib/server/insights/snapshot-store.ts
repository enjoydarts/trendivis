import type { InsightsCompany, InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import { summarizeInsights } from '@trendivis/core';
import { exchangeSessions, marketConfig, type ExchangeCalendarYears } from '@trendivis/providers';
import { indexSnapshotSecurities } from './snapshot-security-catalog.ts';
import { mergeScreeningMetrics, type ScreeningMetricRevision } from './screen-metric-revision.ts';

const targetChunkBytes = 512 * 1024;
const maximumCompanyBytes = 2 * 1024 * 1024;
const uploadConcurrency = 8;

type SnapshotRow = {
	snapshot_id: string;
	market: InsightsMarket;
	session: string;
	time_zone: InsightsSnapshot['timeZone'];
	scope: InsightsSnapshot['scope'] | null;
	source_cutoff: string;
	input_sha256: string;
	company_count: number;
	chunk_count: number;
	fx_json: string | null;
	benchmark_json: string | null;
	summary_json: string;
	status: 'building' | 'complete' | 'deleting';
	sequence: number;
};

type ChunkDescriptor = {
	chunkIndex: number;
	objectKey: string;
	sha256: string;
	companyCount: number;
	byteLength: number;
	bytes: Uint8Array;
};

type ChunkRow = {
	chunk_index: number;
	object_key: string;
	sha256: string;
	company_count: number;
	byte_length: number;
};

export type InsightsMarketSummary = ReturnType<typeof summarizeInsights> & {
	fx: InsightsSnapshot['fx'];
};

export type InsightsSnapshotPublishResult = {
	snapshotId: string;
	market: InsightsMarket;
	latestSnapshotId: string;
	isLatest: boolean;
};

export class InsightsSnapshotStoreError extends Error {
	readonly status: 400 | 404 | 409 | 503;
	readonly code: string;

	constructor(status: 400 | 404 | 409 | 503, code: string, message: string) {
		super(message);
		this.name = 'InsightsSnapshotStoreError';
		this.status = status;
		this.code = code;
	}
}

function canonicalJson(value: unknown): string {
	if (typeof value === 'number' && !Number.isFinite(value)) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_invalid',
			'Snapshot contains a non-finite number'
		);
	}
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, entry]) => entry !== undefined)
			.sort(([left], [right]) => left.localeCompare(right, 'en'));
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
	}
	const encoded = JSON.stringify(value);
	if (encoded === undefined)
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_invalid',
			'Snapshot contains an unsupported value'
		);
	return encoded;
}

async function sha256(bytes: Uint8Array): Promise<string> {
	const input = new Uint8Array(bytes.byteLength);
	input.set(bytes);
	const digest = await crypto.subtle.digest('SHA-256', input.buffer);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function utf8(value: string) {
	return new TextEncoder().encode(value);
}

function parseDate(value: string) {
	if (!/^\d{4}-\d\d-\d\d$/.test(value)) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
		? parsed
		: null;
}

function marketClose(session: string, market: InsightsMarket, knownClose?: string) {
	if (knownClose) return Date.parse(knownClose);
	const localNoon = new Date(`${session}T12:00:00Z`);
	const offset = new Intl.DateTimeFormat('en-US', {
		timeZone: marketConfig[market].timezone,
		timeZoneName: 'longOffset'
	})
		.formatToParts(localNoon)
		.find(({ type }) => type === 'timeZoneName')
		?.value.replace('GMT', '');
	if (offset === undefined) return Number.NaN;
	return Date.parse(`${session}T${marketConfig[market].close}:00${offset || 'Z'}`);
}

function validateSnapshot(snapshot: InsightsSnapshot, calendarYears?: ExchangeCalendarYears) {
	if (snapshot.market !== 'JP' && snapshot.market !== 'US') {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_market_invalid',
			'Snapshot market must be JP or US'
		);
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(snapshot.id)) {
		throw new InsightsSnapshotStoreError(400, 'snapshot_id_invalid', 'Snapshot ID is invalid');
	}
	const sessionTime = parseDate(snapshot.session);
	if (sessionTime === null) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_session_invalid',
			'Snapshot session must be a valid market date'
		);
	}
	const expectedTimeZone = marketConfig[snapshot.market].timezone;
	if (snapshot.timeZone !== expectedTimeZone) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_market_mismatch',
			'Snapshot time zone does not match its market'
		);
	}
	const weekDay = new Date(sessionTime).getUTCDay();
	if (weekDay === 0 || weekDay === 6) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_session_invalid',
			'Snapshot session cannot be a weekend'
		);
	}
	const knownSessions = exchangeSessions(
		snapshot.market,
		snapshot.session,
		snapshot.session,
		calendarYears
	);
	if (knownSessions && knownSessions.length !== 1) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_session_invalid',
			'Snapshot session is not an exchange session'
		);
	}
	const cutoff = Date.parse(snapshot.cutoff);
	const cutoffParts = snapshot.cutoff.match(
		/^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,3})?Z$/
	);
	if (
		!cutoffParts ||
		parseDate(cutoffParts[1]!) === null ||
		Number(cutoffParts[2]) > 23 ||
		Number(cutoffParts[3]) > 59 ||
		Number(cutoffParts[4]) > 59 ||
		!Number.isFinite(cutoff) ||
		new Date(cutoff).toISOString().slice(0, 19) !== snapshot.cutoff.slice(0, 19)
	) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_cutoff_invalid',
			'Snapshot cutoff must be a UTC timestamp'
		);
	}
	if (cutoff > Date.now() + 5 * 60_000) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_cutoff_future',
			'Snapshot cutoff cannot be in the future'
		);
	}
	const close = marketClose(snapshot.session, snapshot.market, knownSessions?.[0]?.closesAt);
	if (!Number.isFinite(close) || cutoff < close) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_cutoff_before_close',
			'Snapshot cutoff precedes the market close'
		);
	}
	if (!Array.isArray(snapshot.companies)) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_companies_invalid',
			'Snapshot companies must be an array'
		);
	}
	if (snapshot.companies.length === 0) {
		throw new InsightsSnapshotStoreError(
			400,
			'snapshot_empty',
			'Snapshot must contain at least one company'
		);
	}
	const ids = new Set<string>();
	for (const company of snapshot.companies) {
		if (
			!company.id ||
			ids.has(company.id) ||
			typeof company.code !== 'string' ||
			typeof company.name !== 'string' ||
			!Array.isArray(company.chart)
		) {
			throw new InsightsSnapshotStoreError(
				400,
				'snapshot_company_invalid',
				'Snapshot company IDs must be unique and complete'
			);
		}
		ids.add(company.id);
		let priorDate = '';
		for (const point of company.chart) {
			if (
				parseDate(point.date) === null ||
				point.date > snapshot.session ||
				point.date <= priorDate
			) {
				throw new InsightsSnapshotStoreError(
					400,
					'snapshot_chart_invalid',
					'Company price history must be ordered and no later than the snapshot session'
				);
			}
			if (point.close !== null && !Number.isFinite(point.close)) {
				throw new InsightsSnapshotStoreError(
					400,
					'snapshot_chart_invalid',
					'Company price history contains an invalid close'
				);
			}
			priorDate = point.date;
		}
	}
}

function snapshotHeader(snapshot: InsightsSnapshot, companyHashes: string[]) {
	return {
		id: snapshot.id,
		market: snapshot.market,
		session: snapshot.session,
		timeZone: snapshot.timeZone,
		cutoff: snapshot.cutoff,
		scope: snapshot.scope ?? null,
		fx: snapshot.fx,
		benchmark: snapshot.benchmark,
		companyHashes
	};
}

function chunkCompanies(companies: readonly InsightsCompany[]) {
	const batches: InsightsCompany[][] = [];
	let batch: InsightsCompany[] = [];
	let batchBytes = 2;
	for (const company of companies) {
		const encoded = canonicalJson(company);
		const companyBytes = utf8(encoded).byteLength;
		const singleSize = companyBytes + 2;
		if (singleSize > maximumCompanyBytes) {
			throw new InsightsSnapshotStoreError(
				400,
				'snapshot_company_too_large',
				'A company record exceeds the supported size'
			);
		}
		const separatorBytes = batch.length === 0 ? 0 : 1;
		if (batch.length > 0 && batchBytes + separatorBytes + companyBytes > targetChunkBytes) {
			batches.push(batch);
			batch = [company];
			batchBytes = singleSize;
		} else {
			batch.push(company);
			batchBytes += separatorBytes + companyBytes;
		}
	}
	if (batch.length > 0) batches.push(batch);
	return batches;
}

async function prepareContent(snapshot: InsightsSnapshot) {
	const companyHashes: string[] = [];
	const hashBatchSize = 64;
	for (let offset = 0; offset < snapshot.companies.length; offset += hashBatchSize) {
		const batch = snapshot.companies.slice(offset, offset + hashBatchSize);
		companyHashes.push(
			...(await Promise.all(batch.map((company) => sha256(utf8(canonicalJson(company))))))
		);
	}
	const contentHash = await sha256(utf8(canonicalJson(snapshotHeader(snapshot, companyHashes))));
	const companyChunks = chunkCompanies(snapshot.companies);
	const chunks: ChunkDescriptor[] = [];
	for (const [chunkIndex, companies] of companyChunks.entries()) {
		const bytes = utf8(`[${companies.map(canonicalJson).join(',')}]`);
		chunks.push({
			chunkIndex,
			objectKey: `private/insights/${snapshot.market}/${snapshot.id}/${contentHash}/${chunkIndex.toString().padStart(5, '0')}.json`,
			sha256: await sha256(bytes),
			companyCount: companies.length,
			byteLength: bytes.byteLength,
			bytes
		});
	}
	return { contentHash, chunks };
}

function summaryFor(snapshot: InsightsSnapshot): InsightsMarketSummary {
	return { ...summarizeInsights(snapshot), fx: snapshot.fx };
}

function snapshotWithCompanies(row: SnapshotRow, companies: InsightsCompany[]): InsightsSnapshot {
	return {
		market: row.market,
		id: row.snapshot_id,
		session: row.session,
		timeZone: row.time_zone,
		cutoff: row.source_cutoff,
		scope: row.scope ?? undefined,
		companies,
		fx: row.fx_json ? JSON.parse(row.fx_json) : null,
		benchmark: row.benchmark_json ? JSON.parse(row.benchmark_json) : null
	};
}

function catalogObjectKey(market: InsightsMarket, snapshotId: string, inputHash: string) {
	return `private/insights/${market}/${snapshotId}/${inputHash}/catalog-v1.json`;
}

function metricRevisionKey(row: SnapshotRow) {
	return `private/insights/${row.market}/${row.snapshot_id}/${row.input_sha256}/screen-metrics-v2.json`;
}

export class InsightsSnapshotStore {
	private readonly db: D1Database;
	private readonly history: R2Bucket;

	constructor(db: D1Database, history: R2Bucket) {
		this.db = db;
		this.history = history;
	}

	async publish(
		snapshot: InsightsSnapshot,
		calendarYears?: ExchangeCalendarYears
	): Promise<InsightsSnapshotPublishResult> {
		validateSnapshot(snapshot, calendarYears);
		const sourceSnapshot: InsightsSnapshot = {
			...snapshot,
			cutoff: new Date(Date.parse(snapshot.cutoff)).toISOString()
		};
		const summary = summaryFor(sourceSnapshot);
		const { contentHash, chunks } = await prepareContent(sourceSnapshot);
		const now = Date.now();
		await this.db
			.prepare(
				`INSERT INTO insights_snapshots
			 (snapshot_id, mode, market, session, time_zone, scope, source_cutoff, input_sha256,
			  company_count, chunk_count, fx_json, benchmark_json, summary_json, status, created_at, updated_at)
			 VALUES (?, 'private', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'building', ?, ?)
			 ON CONFLICT(snapshot_id) DO NOTHING`
			)
			.bind(
				sourceSnapshot.id,
				sourceSnapshot.market,
				sourceSnapshot.session,
				sourceSnapshot.timeZone,
				sourceSnapshot.scope ?? null,
				sourceSnapshot.cutoff,
				contentHash,
				sourceSnapshot.companies.length,
				chunks.length,
				sourceSnapshot.fx ? JSON.stringify(sourceSnapshot.fx) : null,
				sourceSnapshot.benchmark ? JSON.stringify(sourceSnapshot.benchmark) : null,
				JSON.stringify(summary),
				now,
				now
			)
			.run();
		const reserved = await this.snapshotRow(sourceSnapshot.market, sourceSnapshot.id);
		if (
			!reserved ||
			reserved.input_sha256 !== contentHash ||
			reserved.session !== sourceSnapshot.session ||
			reserved.source_cutoff !== sourceSnapshot.cutoff
		) {
			throw new InsightsSnapshotStoreError(
				409,
				'snapshot_id_conflict',
				'Snapshot ID already exists with different input'
			);
		}
		if (reserved.status === 'deleting') {
			throw new InsightsSnapshotStoreError(
				409,
				'snapshot_cleanup_in_progress',
				'Snapshot cleanup is in progress'
			);
		}
		if (
			reserved.company_count !== sourceSnapshot.companies.length ||
			reserved.chunk_count !== chunks.length
		) {
			throw new InsightsSnapshotStoreError(
				409,
				'snapshot_id_conflict',
				'Snapshot ID already exists with different input'
			);
		}
		if (reserved.status === 'complete') return this.publishResult(sourceSnapshot);

		if ((await this.assertWritable(sourceSnapshot.id)) === 'complete')
			return this.publishResult(sourceSnapshot);
		await this.stageManifest(sourceSnapshot.id, chunks);
		for (let index = 0; index < chunks.length; index += uploadConcurrency) {
			if ((await this.assertWritable(sourceSnapshot.id)) === 'complete')
				return this.publishResult(sourceSnapshot);
			const batch = chunks.slice(index, index + uploadConcurrency);
			const uploadResults = await Promise.allSettled(
				batch.map(({ objectKey, bytes, sha256: digest }) =>
					this.history.put(objectKey, bytes, {
						httpMetadata: { contentType: 'application/json; charset=utf-8' },
						customMetadata: { sha256: digest, snapshotId: sourceSnapshot.id }
					})
				)
			);
			const failedUpload = uploadResults.find((result) => result.status === 'rejected');
			if (failedUpload?.status === 'rejected') throw failedUpload.reason;
			await this.db
				.prepare(
					`UPDATE insights_snapshots SET updated_at = ? WHERE snapshot_id = ? AND status = 'building'`
				)
				.bind(Date.now(), sourceSnapshot.id)
				.run();
		}
		if ((await this.assertWritable(sourceSnapshot.id)) === 'complete')
			return this.publishResult(sourceSnapshot);
		await this.writeCatalog(
			sourceSnapshot.id,
			catalogObjectKey(sourceSnapshot.market, sourceSnapshot.id, contentHash),
			sourceSnapshot.companies.map((company) => ({ ...company, chart: [] }))
		);

		const completeAt = Date.now();
		await this.db.batch([
			this.db
				.prepare(
					`UPDATE insights_snapshots SET status = 'complete', completed_at = ?, updated_at = ?
				 WHERE snapshot_id = ? AND input_sha256 = ? AND status = 'building'
				 AND (SELECT count(*) FROM insights_snapshot_chunks WHERE snapshot_id = ?) = chunk_count
				 AND COALESCE((SELECT sum(company_count) FROM insights_snapshot_chunks WHERE snapshot_id = ?), 0) = company_count`
				)
				.bind(
					completeAt,
					completeAt,
					sourceSnapshot.id,
					contentHash,
					sourceSnapshot.id,
					sourceSnapshot.id
				),
			this.db
				.prepare(
					`INSERT INTO insights_latest_snapshots (mode, market, snapshot_id)
				 SELECT 'private', candidate.market, candidate.snapshot_id
				 FROM insights_snapshots AS candidate
				 WHERE candidate.snapshot_id = ? AND candidate.status = 'complete'
			 ON CONFLICT(mode, market) DO UPDATE SET snapshot_id = excluded.snapshot_id
			 WHERE EXISTS (
				 SELECT 1 FROM insights_snapshots AS candidate
				 JOIN insights_snapshots AS current ON current.snapshot_id = insights_latest_snapshots.snapshot_id
				 WHERE candidate.snapshot_id = excluded.snapshot_id
					 AND ((candidate.scope = 'full' AND current.scope IS NOT 'full')
						 OR ((candidate.scope = 'full' OR current.scope IS NOT 'full') AND (
							 candidate.session > current.session
							 OR (candidate.session = current.session AND candidate.source_cutoff > current.source_cutoff)
							 OR (candidate.session = current.session AND candidate.source_cutoff = current.source_cutoff
								 AND candidate.sequence > current.sequence))))
			 )`
				)
				.bind(sourceSnapshot.id)
		]);

		const completed = await this.snapshotRow(sourceSnapshot.market, sourceSnapshot.id);
		if (!completed || completed.status !== 'complete') {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_incomplete',
				'Snapshot chunks were not fully committed'
			);
		}
		await this.indexSecurities(sourceSnapshot);
		return this.publishResult(sourceSnapshot);
	}

	private async publishResult(snapshot: InsightsSnapshot): Promise<InsightsSnapshotPublishResult> {
		const latestSnapshotId = await this.latestId(snapshot.market);
		if (!latestSnapshotId) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_publication_failed',
				'No complete market snapshot is published'
			);
		}
		return {
			snapshotId: snapshot.id,
			market: snapshot.market,
			latestSnapshotId,
			isLatest: latestSnapshotId === snapshot.id
		};
	}

	async getLatest(market: InsightsMarket): Promise<InsightsSnapshot | null> {
		const id = await this.latestId(market);
		return id ? this.get(market, id) : null;
	}

	async getLatestCatalog(market: InsightsMarket): Promise<InsightsSnapshot | null> {
		const id = await this.latestId(market);
		return id ? this.getCatalog(market, id) : null;
	}

	/** The search, saved, and alert views use the same published data without price chart payloads. */
	async getCatalog(market: InsightsMarket, snapshotId: string): Promise<InsightsSnapshot | null> {
		const row = await this.snapshotRow(market, snapshotId);
		if (row?.status !== 'complete') return null;
		const [snapshot, revision] = await Promise.all([
			this.readCatalog(row),
			this.history
				.get(metricRevisionKey(row))
				.then(async (object) => {
					const value = await object?.json<ScreeningMetricRevision>();
					return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
				})
				.catch(() => null)
		]);
		if (!snapshot || !revision) return snapshot;
		return {
			...snapshot,
			companies: snapshot.companies.map((company) =>
				mergeScreeningMetrics(company, revision[company.id])
			)
		};
	}

	/** Reads the original catalog without replaying newer metric revisions or downloading repair chunks. */
	async getOriginalCatalog(market: InsightsMarket, snapshotId: string) {
		const row = await this.snapshotRow(market, snapshotId);
		return row?.status === 'complete' ? this.readCatalog(row, false) : null;
	}

	async hasScreenMetricRevision(
		market: InsightsMarket,
		snapshotId: string,
		sourceVersion?: string
	): Promise<boolean> {
		const row = await this.snapshotRow(market, snapshotId);
		if (row?.status !== 'complete') return false;
		const revision = await this.history.head(metricRevisionKey(row));
		return (
			revision !== null &&
			(sourceVersion === undefined || revision.customMetadata?.sourceVersion === sourceVersion)
		);
	}

	async writeScreenMetricRevision(
		market: InsightsMarket,
		snapshotId: string,
		revision: ScreeningMetricRevision,
		sourceVersion?: string
	) {
		const row = await this.snapshotRow(market, snapshotId);
		if (row?.status !== 'complete') return false;
		await this.history.put(metricRevisionKey(row), JSON.stringify(revision), {
			httpMetadata: { contentType: 'application/json' },
			customMetadata: sourceVersion === undefined ? undefined : { sourceVersion }
		});
		return true;
	}

	private async readCatalog(row: SnapshotRow, repair = true): Promise<InsightsSnapshot | null> {
		const { market, snapshot_id: snapshotId } = row;
		const key = catalogObjectKey(market, snapshotId, row.input_sha256);
		try {
			const index = await this.db
				.prepare(
					'SELECT object_key, sha256, byte_length FROM insights_snapshot_catalogs WHERE snapshot_id = ?'
				)
				.bind(snapshotId)
				.first<{ object_key: string; sha256: string; byte_length: number }>();
			if (index?.object_key === key) {
				const object = await this.history.get(key);
				if (object) {
					const bytes = new Uint8Array(await object.arrayBuffer());
					if (bytes.byteLength === index.byte_length && (await sha256(bytes)) === index.sha256) {
						const companies: unknown = JSON.parse(
							new TextDecoder('utf-8', { fatal: true }).decode(bytes)
						);
						if (Array.isArray(companies) && companies.length === row.company_count)
							return snapshotWithCompanies(row, companies as InsightsCompany[]);
					}
				}
			}
		} catch {
			// The complete source snapshot remains available while the derived catalog is repaired.
		}
		if (!repair) return null;
		const snapshot = await this.get(market, snapshotId);
		if (!snapshot) return null;
		const companies = snapshot.companies.map((company) => ({ ...company, chart: [] }));
		await this.indexSecurities(snapshot);
		try {
			await this.writeCatalog(snapshotId, key, companies);
		} catch {
			// A projection failure must not block an authenticated read of the completed source.
		}
		return { ...snapshot, companies };
	}

	private async indexSecurities(snapshot: InsightsSnapshot) {
		try {
			await indexSnapshotSecurities(this.db, snapshot);
		} catch {
			console.warn('Published Insights security lookup could not be indexed');
		}
	}

	private async writeCatalog(snapshotId: string, key: string, companies: InsightsCompany[]) {
		const bytes = utf8(JSON.stringify(companies));
		const digest = await sha256(bytes);
		await this.history.put(key, bytes, { httpMetadata: { contentType: 'application/json' } });
		await this.db
			.prepare(
				`INSERT INTO insights_snapshot_catalogs (snapshot_id, object_key, sha256, byte_length)
			VALUES (?, ?, ?, ?) ON CONFLICT(snapshot_id) DO UPDATE SET
			object_key=excluded.object_key, sha256=excluded.sha256, byte_length=excluded.byte_length`
			)
			.bind(snapshotId, key, digest, bytes.byteLength)
			.run();
	}

	async getLatestSummary(market: InsightsMarket): Promise<InsightsMarketSummary | null> {
		const row = await this.db
			.prepare(
				`SELECT snapshot.summary_json FROM insights_latest_snapshots AS latest
			 JOIN insights_snapshots AS snapshot ON snapshot.snapshot_id = latest.snapshot_id
			 WHERE latest.mode = 'private' AND latest.market = ? AND snapshot.status = 'complete'`
			)
			.bind(market)
			.first<{ summary_json: string }>();
		return row ? (JSON.parse(row.summary_json) as InsightsMarketSummary) : null;
	}

	async getCompany(
		market: InsightsMarket,
		snapshotId: string,
		position: number,
		instrumentId: string
	): Promise<InsightsCompany | null> {
		const row = await this.snapshotRow(market, snapshotId);
		if (row?.status !== 'complete' || position < 0 || position >= row.company_count) return null;
		const chunks = await this.readManifest(row);
		let offset = position;
		for (const chunk of chunks) {
			if (offset < chunk.company_count) {
				const company = (await this.readChunk(chunk))[offset];
				if (company?.id !== instrumentId)
					throw new InsightsSnapshotStoreError(
						503,
						'snapshot_manifest_invalid',
						'Company position does not match the published snapshot'
					);
				return company;
			}
			offset -= chunk.company_count;
		}
		return null;
	}

	async getPublishedChunk(market: InsightsMarket, snapshotId: string, index: number) {
		const row = await this.snapshotRow(market, snapshotId);
		if (row?.status !== 'complete') return null;
		const chunk = (await this.readManifest(row))[index];
		return chunk ? this.readChunk(chunk) : null;
	}

	async get(market: InsightsMarket, snapshotId: string): Promise<InsightsSnapshot | null> {
		const row = await this.snapshotRow(market, snapshotId);
		if (!row || row.status !== 'complete') return null;
		const chunks = await this.readManifest(row);
		const companies: InsightsCompany[] = [];
		const companyHashes: string[] = [];
		for (const chunk of chunks) {
			for (const company of await this.readChunk(chunk)) {
				companies.push(company);
				companyHashes.push(await sha256(utf8(canonicalJson(company))));
			}
		}
		const snapshot = snapshotWithCompanies(row, companies);
		const inputHash = await sha256(utf8(canonicalJson(snapshotHeader(snapshot, companyHashes))));
		if (inputHash !== row.input_sha256) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_checksum_mismatch',
				'Published snapshot failed its content checksum'
			);
		}
		return snapshot;
	}

	private async readManifest(row: SnapshotRow) {
		const manifest = await this.db
			.prepare(
				`SELECT chunk_index, object_key, sha256, company_count, byte_length
			 FROM insights_snapshot_chunks WHERE snapshot_id = ? ORDER BY chunk_index`
			)
			.bind(row.snapshot_id)
			.all<ChunkRow>();
		const chunks = manifest.results ?? [];
		if (chunks.length !== row.chunk_count) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_manifest_incomplete',
				'Snapshot manifest is incomplete'
			);
		}
		for (const [expectedIndex, chunk] of chunks.entries()) {
			if (
				chunk.chunk_index !== expectedIndex ||
				!chunk.object_key.startsWith(
					`private/insights/${row.market}/${row.snapshot_id}/${row.input_sha256}/`
				)
			) {
				throw new InsightsSnapshotStoreError(
					503,
					'snapshot_manifest_invalid',
					'Snapshot manifest is invalid'
				);
			}
		}
		if (chunks.reduce((count, chunk) => count + chunk.company_count, 0) !== row.company_count) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_company_count_mismatch',
				'Published snapshot company count does not match'
			);
		}
		return chunks;
	}

	private async readChunk(chunk: ChunkRow): Promise<InsightsCompany[]> {
		const object = await this.history.get(chunk.object_key);
		if (!object)
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_chunk_missing',
				'A published snapshot chunk is missing'
			);
		const bytes = new Uint8Array(await object.arrayBuffer());
		if (bytes.byteLength !== chunk.byte_length || (await sha256(bytes)) !== chunk.sha256) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_chunk_corrupt',
				'A published snapshot chunk failed its checksum'
			);
		}
		let decoded: unknown;
		try {
			decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
		} catch {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_chunk_corrupt',
				'A published snapshot chunk is not valid JSON'
			);
		}
		if (!Array.isArray(decoded) || decoded.length !== chunk.company_count) {
			throw new InsightsSnapshotStoreError(
				503,
				'snapshot_chunk_corrupt',
				'A published snapshot chunk has an invalid company count'
			);
		}
		return decoded as InsightsCompany[];
	}

	async cleanupAbandoned(beforeMs: number): Promise<number> {
		if (!Number.isSafeInteger(beforeMs) || beforeMs < 0) {
			throw new InsightsSnapshotStoreError(
				400,
				'cleanup_cutoff_invalid',
				'Cleanup cutoff must be a non-negative timestamp'
			);
		}
		const abandoned = await this.db
			.prepare(
				`SELECT snapshot_id FROM insights_snapshots
			 WHERE status = 'deleting' OR (status = 'building' AND updated_at < ?)`
			)
			.bind(beforeMs)
			.all<{ snapshot_id: string }>();
		const ids = (abandoned.results ?? []).map(({ snapshot_id }) => snapshot_id);
		let deleted = 0;
		for (const snapshotId of ids) {
			await this.db
				.prepare(
					`UPDATE insights_snapshots SET status = 'deleting', updated_at = ?
				 WHERE snapshot_id = ? AND status = 'building' AND updated_at < ?`
				)
				.bind(Date.now(), snapshotId, beforeMs)
				.run();
			const row = await this.db
				.prepare(`SELECT snapshot_id, status, market FROM insights_snapshots WHERE snapshot_id = ?`)
				.bind(snapshotId)
				.first<{ snapshot_id: string; status: string; market: InsightsMarket }>();
			if (row?.status !== 'deleting') continue;
			await this.deleteSnapshotObjects(row.market, snapshotId);
			const result = await this.db
				.prepare(`DELETE FROM insights_snapshots WHERE snapshot_id = ? AND status = 'deleting'`)
				.bind(snapshotId)
				.run();
			deleted += result.meta.changes;
		}
		return deleted;
	}

	private async stageManifest(snapshotId: string, chunks: ChunkDescriptor[]) {
		if (!chunks.length) {
			throw new InsightsSnapshotStoreError(
				400,
				'snapshot_empty',
				'Snapshot must contain at least one company'
			);
		}
		const manifest = chunks.map(
			({ chunkIndex, objectKey, sha256: digest, companyCount, byteLength }) => ({
				chunkIndex,
				objectKey,
				sha256: digest,
				companyCount,
				byteLength
			})
		);
		await this.db
			.prepare(
				`INSERT INTO insights_snapshot_chunks
			 (snapshot_id, chunk_index, object_key, sha256, company_count, byte_length)
			 SELECT ?1, json_extract(entry.value, '$.chunkIndex'), json_extract(entry.value, '$.objectKey'),
				json_extract(entry.value, '$.sha256'), json_extract(entry.value, '$.companyCount'),
				json_extract(entry.value, '$.byteLength')
			 FROM json_each(?2) AS entry
			 WHERE true
			 ON CONFLICT(snapshot_id, chunk_index) DO NOTHING`
			)
			.bind(snapshotId, JSON.stringify(manifest))
			.run();
		const stored = await this.db
			.prepare(
				`SELECT chunk_index, object_key, sha256, company_count, byte_length
			 FROM insights_snapshot_chunks WHERE snapshot_id = ? ORDER BY chunk_index`
			)
			.bind(snapshotId)
			.all<ChunkRow>();
		if (
			stored.results?.length !== chunks.length ||
			chunks.some((chunk, index) => {
				const row = stored.results?.[index];
				return (
					!row ||
					row.chunk_index !== chunk.chunkIndex ||
					row.object_key !== chunk.objectKey ||
					row.sha256 !== chunk.sha256 ||
					row.company_count !== chunk.companyCount ||
					row.byte_length !== chunk.byteLength
				);
			})
		) {
			throw new InsightsSnapshotStoreError(
				409,
				'snapshot_id_conflict',
				'Snapshot manifest conflicts with an earlier write'
			);
		}
	}

	private async assertWritable(snapshotId: string): Promise<'building' | 'complete'> {
		const row = await this.db
			.prepare(`SELECT status FROM insights_snapshots WHERE snapshot_id = ?`)
			.bind(snapshotId)
			.first<{ status: string }>();
		if (row?.status === 'complete') return 'complete';
		if (row?.status !== 'building') {
			throw new InsightsSnapshotStoreError(
				409,
				'snapshot_not_building',
				'Snapshot is no longer writable'
			);
		}
		return 'building';
	}

	private async snapshotRow(market: InsightsMarket, snapshotId: string) {
		return this.db
			.prepare(
				`SELECT snapshot_id, market, session, time_zone, scope, source_cutoff, input_sha256,
			 company_count, chunk_count, fx_json, benchmark_json, summary_json, status, sequence
			 FROM insights_snapshots WHERE market = ? AND snapshot_id = ? AND mode = 'private'`
			)
			.bind(market, snapshotId)
			.first<SnapshotRow>();
	}

	private async latestId(market: InsightsMarket) {
		const row = await this.db
			.prepare(
				`SELECT snapshot.snapshot_id FROM insights_latest_snapshots AS latest
			 JOIN insights_snapshots AS snapshot ON snapshot.snapshot_id = latest.snapshot_id
			 WHERE latest.mode = 'private' AND latest.market = ? AND snapshot.status = 'complete'`
			)
			.bind(market)
			.first<{ snapshot_id: string }>();
		return row?.snapshot_id ?? null;
	}

	private async deleteSnapshotObjects(market: InsightsMarket, snapshotId: string) {
		const prefix = `private/insights/${market}/${snapshotId}/`;
		let cursor: string | undefined;
		do {
			const page = await this.history.list({ prefix, cursor, limit: 1000 });
			if (page.objects.length) await this.history.delete(page.objects.map(({ key }) => key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
}
