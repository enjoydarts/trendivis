import { sha256 } from './v03/artifacts.ts';

const utcMilliseconds = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const maxPages = 512;
const maxVectorBytes = 512 * 1024;
const pageVector = `(SELECT json_group_array(json_object(
	'phase', page.phase, 'ordinal', page.ordinal, 'cursor', page.input_cursor,
	'nextCursor', page.next_cursor, 'observedAt', page.observed_at, 'rowCount', page.row_count,
	'skippedCount', page.skipped_count, 'artifactKey', page.artifact_key,
	'artifactHash', page.artifact_sha256
) ORDER BY page.phase, page.ordinal)
FROM market_jquants_pages AS page WHERE page.job_id = scan.id)`;
const scanEligible = `scan.completed_at IS NOT NULL
	AND NOT EXISTS (
		SELECT 1 FROM market_jquants_pages AS page
		WHERE page.job_id = scan.id AND page.session_date <> scan.session_date
	)
	AND (SELECT count(*) FROM market_jquants_pages AS page WHERE page.job_id = scan.id) <= ${maxPages}
	AND NOT EXISTS (
		SELECT 1 FROM market_jquants_capture_witnesses AS witness WHERE witness.job_id = scan.id
	)`;
const importEligible = `CASE WHEN json_valid(source.instrument_json) THEN
	json_extract(source.instrument_json, '$.id') = source.instrument_id
	AND json_extract(source.instrument_json, '$.provider') = 'jquants'
	AND json_extract(source.instrument_json, '$.market') = 'JP'
END
	AND strftime('%Y-%m-%dT%H:%M:%fZ', source.observed_at) IS source.observed_at
	AND NOT EXISTS (
		SELECT 1 FROM market_import_capture_witnesses AS witness WHERE witness.import_id = source.id
	)`;

interface ScanSource {
	sessionDate: string;
	completedAt: string;
	pagesJson: string;
}

interface ScanPage {
	phase: 'master' | 'prices';
	ordinal: number;
	cursor: string | null;
	nextCursor: string | null;
	observedAt: string;
	rowCount: number;
	skippedCount: number;
	artifactKey: string;
	artifactHash: string;
}

function verifiedVector(jobId: string, source: ScanSource): boolean {
	const pages = JSON.parse(source.pagesJson) as ScanPage[];
	let previous: ScanPage | undefined;
	for (const page of pages) {
		const continuation = previous?.phase === page.phase;
		const time = Date.parse(page.observedAt);
		if (
			!Number.isFinite(time) ||
			new Date(time).toISOString() !== page.observedAt ||
			!Number.isSafeInteger(page.rowCount) ||
			!Number.isSafeInteger(page.skippedCount) ||
			page.skippedCount < 0 ||
			page.skippedCount > page.rowCount ||
			!/^[a-f0-9]{64}$/.test(page.artifactHash) ||
			page.artifactKey !==
				`market-data/jquants/v1/${jobId}/${source.sessionDate}/${page.phase}/${page.artifactHash}.json`
		)
			return false;
		if (continuation && previous) {
			if (
				previous.nextCursor === null ||
				page.ordinal !== previous.ordinal + 1 ||
				page.cursor !== previous.nextCursor ||
				page.observedAt < previous.observedAt
			)
				return false;
		} else if (
			page.ordinal !== 1 ||
			page.cursor !== null ||
			(previous
				? previous.phase !== 'master' ||
					previous.nextCursor !== null ||
					page.phase !== 'prices' ||
					page.observedAt < previous.observedAt
				: page.phase !== 'master')
		)
			return false;
		previous = page;
	}
	return previous?.phase === 'prices' && previous.nextCursor === null;
}

/** Availability is attested in a new transaction after the source becomes visible. */
export class MarketCaptureWitnesses {
	private readonly db: D1Database;
	private readonly now: () => number;

	constructor(db: D1Database, now = Date.now) {
		this.db = db;
		this.now = now;
	}

	private get clock(): string {
		return this.now === Date.now ? `max(?1, ${utcMilliseconds})` : '?1';
	}

	async attestScan(jobId: string): Promise<boolean> {
		const source = await this.db
			.prepare(
				`SELECT scan.session_date AS sessionDate,
			scan.completed_at AS completedAt, ${pageVector} AS pagesJson
			FROM market_jquants_completed_scans AS scan WHERE scan.id = ? AND ${scanEligible}`
			)
			.bind(jobId)
			.first<ScanSource>();
		if (!source) return false;
		const bytes = new TextEncoder().encode(source.pagesJson);
		if (bytes.byteLength > maxVectorBytes || !verifiedVector(jobId, source)) return false;
		const hash = await sha256(bytes);
		// Guard the same completion and complete vector again in the witness transaction.
		const write = await this.db
			.prepare(
				`INSERT INTO market_jquants_capture_witnesses
			(job_id, witnessed_at, pages_sha256, pages_json)
			SELECT scan.id, max(${this.clock}, scan.completed_at, (
				SELECT max(page.observed_at) FROM market_jquants_pages AS page WHERE page.job_id = scan.id
			)), ?2, ?3
			FROM market_jquants_completed_scans AS scan
			WHERE scan.id = ?4 AND scan.session_date = ?5 AND scan.completed_at = ?6
				AND ${scanEligible} AND ${pageVector} = ?3
			ON CONFLICT(job_id) DO NOTHING`
			)
			.bind(
				new Date(this.now()).toISOString(),
				hash,
				source.pagesJson,
				jobId,
				source.sessionDate,
				source.completedAt
			)
			.run();
		return write.meta.changes === 1;
	}

	async attestImport(importId: string): Promise<boolean> {
		// INSERT observes the committed parent and its associated immutable bar observations.
		const write = await this.db
			.prepare(
				`INSERT INTO market_import_capture_witnesses
			(import_id, witnessed_at)
			SELECT source.id, max(${this.clock}, source.observed_at, coalesce((
				SELECT max(observation.available_at) FROM market_bar_observations AS observation
				WHERE observation.job_order = source.job_order AND observation.instrument_id = source.instrument_id
			), source.observed_at))
			FROM market_import_jobs AS source WHERE source.id = ?2 AND ${importEligible}
			ON CONFLICT(import_id) DO NOTHING`
			)
			.bind(new Date(this.now()).toISOString(), importId)
			.run();
		return write.meta.changes === 1;
	}

	async reconcileScans(): Promise<number> {
		const scans = await this.db
			.prepare(
				`SELECT scan.id FROM market_jquants_completed_scans AS scan
			WHERE ${scanEligible} ORDER BY scan.session_date DESC, scan.id LIMIT 4`
			)
			.all<{ id: string }>();
		const results = await Promise.all(scans.results.map(({ id }) => this.attestScan(id)));
		return results.filter(Boolean).length;
	}

	async reconcileImports(): Promise<number> {
		const imports = await this.db
			.prepare(
				`SELECT source.id FROM market_import_jobs AS source
			WHERE ${importEligible} ORDER BY source.job_order DESC LIMIT 8`
			)
			.all<{ id: string }>();
		const results = await Promise.all(imports.results.map(({ id }) => this.attestImport(id)));
		return results.filter(Boolean).length;
	}
}
