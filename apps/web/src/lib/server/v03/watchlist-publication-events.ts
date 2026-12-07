import type { SignalEvent } from '@trendivis/contracts';
import { sha256 } from './artifacts.ts';

export interface StagedWatchlistPublicationPart {
	partIndex: number;
	artifactHash: string;
	events: readonly SignalEvent[];
}

const digest = /^[a-f0-9]{64}$/;
const eventTime = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/;
const eventDate = /^\d{4}-\d\d-\d\d$/;
const encoder = new TextEncoder();
const eventBindingLimit = 512 * 1024;

function isEventDate(value: string) {
	return (
		eventDate.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().startsWith(value)
	);
}

function normalizeObservation(value: string | undefined): string {
	const match = value?.match(eventTime);
	const second = match ? Date.parse(`${match[1]}Z`) : NaN;
	if (!match || !Number.isFinite(second) || !new Date(second).toISOString().startsWith(match[1])) {
		throw new Error('Invalid staged watchlist event observation');
	}
	return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

function* eventBindings(rows: readonly string[]) {
	let group: string[] = [];
	let bytes = 2;
	for (const row of rows) {
		const size = encoder.encode(row).byteLength;
		if (size + 2 > eventBindingLimit)
			throw new Error('Staged watchlist event exceeds the binding budget');
		if (group.length && bytes + size + 1 > eventBindingLimit) {
			yield `[${group.join(',')}]`;
			group = [];
			bytes = 2;
		}
		bytes += size + (group.length ? 1 : 0);
		group.push(row);
	}
	if (group.length) yield `[${group.join(',')}]`;
}

export class WatchlistPublicationEventStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async stage(runKey: string, parts: readonly StagedWatchlistPublicationPart[]): Promise<void> {
		if (
			!digest.test(runKey) ||
			parts.length < 1 ||
			parts.length > 4 ||
			new Set(parts.map(({ partIndex }) => partIndex)).size !== parts.length
		)
			throw new Error('Invalid watchlist event stage wave');
		const eventIds = new Set<string>();
		const prepared = await Promise.all(
			parts.map(async ({ partIndex, artifactHash, events }) => {
				if (
					!Number.isSafeInteger(partIndex) ||
					partIndex < 0 ||
					partIndex >= 800 ||
					!digest.test(artifactHash)
				) {
					throw new Error('Invalid watchlist event stage part');
				}
				const rows = [...events]
					.sort((a, b) => (a.event_id < b.event_id ? -1 : Number(a.event_id > b.event_id)))
					.map((event) => {
						if (
							typeof event.event_id !== 'string' ||
							!event.event_id ||
							!isEventDate(event.event_date) ||
							!isEventDate(event.observed_date) ||
							event.event_date > event.observed_date ||
							eventIds.has(event.event_id)
						) {
							throw new Error('Invalid or duplicate event in watchlist event stage');
						}
						eventIds.add(event.event_id);
						return JSON.stringify([event, normalizeObservation(event.observed_at)]);
					});
				return {
					partIndex,
					artifactHash,
					rows,
					eventHash: await sha256(encoder.encode(`[${rows.join(',')}]`))
				};
			})
		);
		const headers = JSON.stringify(
			prepared.map(({ partIndex, artifactHash, eventHash, rows }) => [
				partIndex,
				artifactHash,
				eventHash,
				rows.length
			])
		);
		const canonical = `json_each(?2) AS entry
			JOIN watchlist_ranked_parts AS ranked ON ranked.run_key = ?1
				AND ranked.part_index = json_extract(entry.value,'$[0]')
				AND ranked.artifact_sha256 = json_extract(entry.value,'$[1]')
			JOIN watchlist_ranking_parts AS ranking USING (run_key, part_index, artifact_sha256)
			JOIN watchlist_publication_parts AS metadata USING (run_key, part_index, artifact_sha256)`;
		const insertHeaders = this.db
			.prepare(
				`INSERT INTO watchlist_staged_event_parts (run_key,part_index,artifact_sha256,event_sha256,event_count)
			SELECT ranked.run_key, ranked.part_index, ranked.artifact_sha256,
				json_extract(entry.value,'$[2]'), json_extract(entry.value,'$[3]')
			FROM ${canonical} JOIN analysis_runs AS run USING (run_key)
			WHERE run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'
				AND run.status = 'active'
			ON CONFLICT (run_key,part_index) DO NOTHING`
			)
			.bind(runKey, headers);
		const insertRows = this.db.prepare(
			`INSERT INTO watchlist_staged_events (run_key,event_id,part_index,instrument_id,event_json)
			SELECT part.run_key, json_extract(entry.value,'$[0].event_id'), part.part_index,
				CASE WHEN json_extract(entry.value,'$[0].observed_date') = run.session_date
					AND json_extract(entry.value,'$[0].strategy_version') = run.strategy_version
					AND json_extract(entry.value,'$[0].engine_version') = run.feature_version
					AND json_extract(entry.value,'$[1]') <= run.input_cutoff_at
					THEN input.instrument_id END,
				json_extract(entry.value,'$[0]')
			FROM watchlist_staged_event_parts AS part JOIN analysis_runs AS run USING (run_key)
			JOIN json_each(?5) AS entry
			LEFT JOIN watchlist_rank_inputs AS input ON input.run_key = part.run_key
				AND input.part_index = part.part_index AND input.instrument_id = json_extract(entry.value,'$[0].instrument_id')
			WHERE part.run_key = ?1 AND part.part_index = ?2 AND part.artifact_sha256 = ?3 AND part.event_sha256 = ?4
				AND run.status = 'active'
				AND NOT EXISTS (
					SELECT 1 FROM watchlist_staged_events AS saved
					WHERE saved.run_key = part.run_key AND saved.part_index = part.part_index
						AND saved.event_id = json_extract(entry.value,'$[0].event_id')
				)`
		);
		const verify = this.db
			.prepare(
				`SELECT part.part_index FROM ${canonical}
			JOIN watchlist_staged_event_parts AS part USING (run_key, part_index, artifact_sha256)
			WHERE part.event_sha256 = json_extract(entry.value,'$[2]')
				AND part.event_count = json_extract(entry.value,'$[3]')
				AND part.event_count = (
					SELECT count(*) FROM watchlist_staged_events WHERE run_key = part.run_key AND part_index = part.part_index
				)`
			)
			.bind(runKey, headers);
		const statements = [insertHeaders];
		for (const { partIndex, artifactHash, eventHash, rows } of prepared) {
			for (const binding of eventBindings(rows)) {
				statements.push(insertRows.bind(runKey, partIndex, artifactHash, eventHash, binding));
			}
		}
		const results = await this.db.batch([...statements, verify]);
		if (results.at(-1)?.results.length !== parts.length)
			throw new Error('Watchlist staged events do not match the canonical ranked part');
	}
}
