import type { Instrument } from '@trendivis/contracts';
import { isProviderSession } from '@trendivis/providers';
import { AnalysisRequestError } from './v03/workspace.ts';

interface HistoricalJpUniverseInput {
	session: string;
	asOf: string;
	after?: string;
}

interface HistoricalJpUniverseSnapshot {
	jobId: string;
	completedAt: string;
	masterPageCount: number;
	members: number;
	supported: number;
	withPrice: number;
}

interface HistoricalJpUniverseItem {
	code: string;
	instrument: Instrument | null;
	hasPrice: boolean;
}

export interface HistoricalJpUniverseResult {
	session: string;
	asOf: string;
	snapshot: HistoricalJpUniverseSnapshot | null;
	items: HistoricalJpUniverseItem[];
	next: string | null;
}

interface SnapshotRow extends HistoricalJpUniverseSnapshot {
	invalidMetadata: number;
	itemsJson: string;
}

const pageSize = 50;
const jstOffsetMs = 9 * 60 * 60 * 1000;
const issueCode = /^[A-Z0-9]{4}[0-9]$/;
const utcTimestamp =
	/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6}))?(?:Z|\+00:00)$/;

function normalizedCutoff({ session, asOf, after }: HistoricalJpUniverseInput, now: number) {
	const match = typeof asOf === 'string' ? utcTimestamp.exec(asOf) : null;
	const millis = match && isProviderSession(match[1]) ? Date.parse(asOf) : NaN;
	const fraction = match?.[2] ?? '';
	// Archive clocks have millisecond precision. Use the lower millisecond as the query boundary.
	if (
		!isProviderSession(session) ||
		session > new Date(now + jstOffsetMs).toISOString().slice(0, 10) ||
		!Number.isFinite(millis) ||
		millis > now ||
		(millis === now && /[1-9]/.test(fraction.slice(3))) ||
		(after !== undefined && (typeof after !== 'string' || !issueCode.test(after)))
	) {
		throw new AnalysisRequestError(
			400,
			'invalid_historical_universe',
			'Choose a valid JP session, UTC cutoff and page cursor'
		);
	}
	const cutoff = new Date(millis).toISOString();
	return {
		cutoff,
		asOf: fraction.length > 3 ? `${cutoff.slice(0, 19)}.${fraction.padEnd(6, '0')}Z` : cutoff
	};
}

// A null master entry is a known unsupported product. An inconsistent object is an integrity error.
const validInstrument = `
	json_extract(master.instrument_json, '$.id') = 'jquants:' || master.code
	AND json_extract(master.instrument_json, '$.symbol') = master.code
	AND json_extract(master.instrument_json, '$.provider') = 'jquants'
	AND json_extract(master.instrument_json, '$.market') = 'JP'
	AND json_extract(master.instrument_json, '$.asset') IN ('stock', 'etf')
	AND json_extract(master.instrument_json, '$.mic') = 'XTKS'
	AND json_extract(master.instrument_json, '$.currency') = 'JPY'
	AND json_extract(master.instrument_json, '$.timezone') = 'Asia/Tokyo'
	AND json_type(master.instrument_json, '$.name') = 'text'
	AND trim(json_extract(master.instrument_json, '$.name')) <> ''
	AND coalesce(json_type(master.instrument_json, '$.localizedNames'), 'object') = 'object'
	AND coalesce(json_type(master.instrument_json, '$.localizedNames.ja'), 'text') = 'text'
	AND coalesce(json_type(master.instrument_json, '$.localizedNames.en'), 'text') = 'text'`;

export class HistoricalJpUniverse {
	private readonly db: D1Database;
	private readonly now: () => number;

	constructor(db: D1Database, now: () => number = Date.now) {
		this.db = db;
		this.now = now;
	}

	async read(input: HistoricalJpUniverseInput): Promise<HistoricalJpUniverseResult> {
		const { session, after } = input;
		const { cutoff, asOf } = normalizedCutoff(input, this.now());
		const row = await this.db
			.prepare(
				`WITH snapshot AS MATERIALIZED (
					SELECT scan.id, scan.completed_at
					FROM market_jquants_completed_scans AS scan
					WHERE scan.session_date = ?1 AND scan.completed_at <= ?2
						AND NOT EXISTS (
							SELECT 1 FROM market_jquants_pages AS page WHERE page.job_id = scan.id
								AND (page.session_date <> ?1 OR page.observed_at > ?2
									OR strftime('%Y-%m-%dT%H:%M:%fZ', page.observed_at) IS NOT page.observed_at)
						)
				), counts AS (
					SELECT count(master.code) AS members, count(master.instrument_json) AS supported,
						count(price.code) FILTER (WHERE master.instrument_json IS NOT NULL) AS withPrice,
						count(master.code) FILTER (
							WHERE master.instrument_json IS NOT NULL AND NOT coalesce((${validInstrument}), 0)
						) AS invalidMetadata
					FROM snapshot
					LEFT JOIN market_jquants_master_entries AS master ON master.job_id = snapshot.id
					LEFT JOIN market_jquants_price_entries AS price ON price.job_id = snapshot.id AND price.code = master.code
				)
				SELECT snapshot.id AS jobId, snapshot.completed_at AS completedAt, counts.*,
					(SELECT count(*) FROM market_jquants_pages AS page
						WHERE page.job_id = snapshot.id AND page.phase = 'master') AS masterPageCount,
					(SELECT json_group_array(json_object(
						'code', item.code, 'instrument', json(item.instrument_json),
						'hasPrice', json(CASE WHEN item.hasPrice THEN 'true' ELSE 'false' END)
					) ORDER BY item.code) FROM (
						SELECT master.code, master.instrument_json,
							EXISTS (SELECT 1 FROM market_jquants_price_entries AS price
								WHERE price.job_id = snapshot.id AND price.code = master.code) AS hasPrice
						FROM market_jquants_master_entries AS master
						WHERE master.job_id = snapshot.id AND master.code > coalesce(?3, '')
						ORDER BY master.code LIMIT ?4
					) AS item) AS itemsJson
				FROM snapshot CROSS JOIN counts`
			)
			.bind(session, cutoff, after ?? null, pageSize + 1)
			.first<SnapshotRow>();
		if (!row) return { session, asOf, snapshot: null, items: [], next: null };
		const { invalidMetadata, itemsJson, ...snapshot } = row;
		if (invalidMetadata > 0) throw new Error('Invalid archived instrument metadata');
		const fetched = JSON.parse(itemsJson) as HistoricalJpUniverseItem[];
		const items = fetched.slice(0, pageSize);
		const next = fetched.length > pageSize ? (items.at(-1)?.code ?? null) : null;
		return { session, asOf, snapshot, items, next };
	}
}
