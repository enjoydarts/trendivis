import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import {
	finalizeV03Market,
	V03_ANALYSIS_CONFIG,
	type V03PreparedInstrument
} from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	WatchlistRankStore,
	type WatchlistRankInput
} from '../../apps/web/src/lib/server/v03/watchlist-rank-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default {};',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const canonical = 'a'.repeat(64);
let db: D1Database;
let store: WatchlistRankStore;
let batch: AnalysisBatchStore<object>;
let manifestSequence = 0;

before(async () => {
	const { DB, HISTORY } = await runtime.getBindings<{ DB: D1Database; HISTORY: R2Bucket }>();
	db = DB;
	for (const name of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'032_watchlist_rank_values'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((query) => query.trim())
				.map((query) => db.prepare(query))
		);
	}
	store = new WatchlistRankStore(db);
	batch = new AnalysisBatchStore(db, HISTORY, { source: 'private', scope: 'watchlist' });
});

after(() => runtime.dispose());

async function runFor(inputs: readonly WatchlistRankInput[]) {
	const run = await batch.enqueue({
		market: 'JP',
		sessionDate: '2026-12-07',
		featureVersion: 'feature/1',
		strategyVersion: 'strategy/1',
		inputManifestHash: (++manifestSequence).toString(16).padStart(64, '0'),
		eligibleInstrumentIds: inputs.map(({ id }) => id)
	});
	assert.ok(await batch.claim(run.runKey));
	return run.runKey;
}

async function receipts(runKey: string, parts: number, failed = -1) {
	await db
		.prepare(
			`INSERT INTO watchlist_chunk_results (run_key, part_index, attempt, artifact_sha256, failed)
		SELECT ?1, key, 1, ?2, key = ?3 FROM json_each(?4)`
		)
		.bind(runKey, canonical, failed, JSON.stringify(Array.from({ length: parts }, () => null)))
		.run();
}

test('stages only canonical successes and independently checks the complete roster before exposing results', async () => {
	const inputs: WatchlistRankInput[] = [
		{
			id: 'small-a',
			currentRankInput: { relativeStrength: 7, returns: [2, 7] },
			previousRankInput: null
		},
		{ id: 'small-b', currentRankInput: null, previousRankInput: null },
		{
			id: 'small-c',
			currentRankInput: { relativeStrength: 0, returns: [2, 7] },
			previousRankInput: null
		}
	];
	const runKey = await runFor(inputs);
	await receipts(runKey, 2, 1);
	await assert.rejects(store.stage(runKey, 0, 'c'.repeat(64), inputs.slice(0, 2)), /canonical/i);
	await assert.rejects(store.stage(runKey, 1, canonical, inputs.slice(2)), /canonical/i);
	await assert.rejects(store.forPart(runKey, 0), /materializ/i);
	await store.stage(runKey, 0, canonical, inputs.slice(0, 2));
	assert.equal(await store.hasPart(runKey, 0, canonical), true);
	assert.equal(await store.hasPart(runKey, 0, 'c'.repeat(64)), false);
	await store.stage(runKey, 0, canonical, [inputs[1], inputs[0]]);
	await assert.rejects(store.stage(runKey, 0, canonical, [inputs[0]]), /canonical/i);
	assert.equal(await store.materialize(runKey, 2), false);
	await db.batch([
		db.prepare('UPDATE analysis_runs SET attempts = 2 WHERE run_key = ?').bind(runKey),
		db.prepare('INSERT INTO watchlist_chunk_results VALUES (?, 1, 2, ?, 0)').bind(runKey, canonical)
	]);
	await store.stage(runKey, 1, canonical, inputs.slice(2));
	await db
		.prepare('DELETE FROM watchlist_rank_inputs WHERE run_key = ? AND instrument_id = ?')
		.bind(runKey, 'small-b')
		.run();
	assert.equal(await store.hasPart(runKey, 0, canonical), false);
	assert.equal(await store.materialize(runKey, 2), false);
	await db
		.prepare(
			'INSERT INTO watchlist_rank_inputs (run_key, instrument_id, part_index) VALUES (?, ?, 0)'
		)
		.bind(runKey, 'small-b')
		.run();
	assert.deepEqual(
		await Promise.all([store.materialize(runKey, 2), store.materialize(runKey, 2)]),
		[true, true]
	);
	assert.equal(await store.materialize(runKey, 1), false);
	assert.equal((await store.forPart(runKey, 0)).get('small-a')?.current.momentum_percentile, 0.5);
	assert.equal(
		(await store.forPart(runKey, 1)).get('small-c')?.current.relative_strength_percentile,
		0
	);
	const combined = await store.forParts(runKey, [1, 0]);
	assert.deepEqual([...combined.keys()], [1, 0]);
	assert.deepEqual(combined.get(0), await store.forPart(runKey, 0));
	assert.deepEqual(combined.get(1), await store.forPart(runKey, 1));
	await assert.rejects(store.forParts(runKey, [0, 0]), /distinct/i);
	await assert.rejects(store.forParts(runKey, []), /one to four/i);
	await assert.rejects(store.forParts(runKey, [0, 1, 2, 3, 4]), /one to four/i);
	await assert.rejects(store.forParts(runKey, [0, 2]), /materializ/i);
	await db
		.prepare('DELETE FROM watchlist_rank_values WHERE run_key = ? AND instrument_id = ?')
		.bind(runKey, 'small-b')
		.run();
	await assert.rejects(store.forPart(runKey, 0), /materializ/i);
	await assert.rejects(store.forParts(runKey, [1, 0]), /materializ/i);
});

function comparativeInputs(count: number): WatchlistRankInput[] {
	let state = 20261207;
	function next() {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state;
	}
	function frame(index: number, prior: boolean) {
		if (index % (prior ? 11 : 13) === 0) return null;
		return {
			relativeStrength: index % 7 === 0 ? null : index % 23 === 0 ? -0 : ((next() % 641) - 320) / 8,
			returns:
				index % 9 === 0
					? null
					: ([((next() % 2001) - 1000) / 4, ((next() % 8001) - 4000) / 8] as const)
		};
	}
	return Array.from({ length: count }, (_, index) => ({
		id: `jquants:${10000 + index}`,
		currentRankInput: frame(index, false),
		previousRankInput: frame(index, true)
	}));
}

function coreRanks(
	inputs: readonly WatchlistRankInput[],
	key: 'currentRankInput' | 'previousRankInput'
) {
	const unscorable = {
		status: 'unscorable',
		score: null,
		grade: null,
		groups: null,
		penalty: null,
		missing: []
	} as const;
	const instruments = inputs.map((input): V03PreparedInstrument => ({
		id: input.id,
		snapshot: null,
		eligibility: { status: 'eligible', reason: null, median_turnover: null },
		scores: { bull: { ...unscorable, missing: [] }, bear: { ...unscorable, missing: [] } },
		qualityFlags: [],
		currentRankInput: input[key],
		previousRankInput: null,
		triggers: []
	}));
	const { instruments: ranked } = finalizeV03Market([
		{
			context: {
				market: 'JP',
				session: '2026-12-07',
				asOf: '2026-12-07T08:30:00Z',
				sessions: ['2026-12-07'],
				config: V03_ANALYSIS_CONFIG
			},
			instruments
		}
	]);
	return new Map(ranked.map(({ instrument_id, ranks }) => [instrument_id, ranks]));
}

for (const count of [1000, 4000]) {
	test(
		`matches the TS reducer exactly across current and prior ties and missing values for ${count} IDs`,
		{ timeout: 120_000 },
		async () => {
			const inputs = comparativeInputs(count);
			const runKey = await runFor(inputs);
			const parts = count / 5;
			await receipts(runKey, parts);
			// Keep emulator requests bounded while exercising out-of-order staging for every part.
			const stagingConcurrency = 4;
			for (let end = parts; end > 0; end -= stagingConcurrency) {
				const start = Math.max(0, end - stagingConcurrency);
				await Promise.all(
					Array.from({ length: end - start }, (_, offset) => {
						const part = start + offset;
						return store.stage(runKey, part, canonical, inputs.slice(part * 5, part * 5 + 5));
					})
				);
			}
			assert.equal(await store.materialize(runKey, parts), true);
			const current = coreRanks(inputs, 'currentRankInput');
			const prior = coreRanks(inputs, 'previousRankInput');
			const { results } = await db
				.prepare(
					`SELECT instrument_id, current_relative, current_momentum, prior_relative, prior_momentum
			FROM watchlist_rank_values WHERE run_key = ? ORDER BY instrument_id`
				)
				.bind(runKey)
				.all<{
					instrument_id: string;
					current_relative: number | null;
					current_momentum: number | null;
					prior_relative: number | null;
					prior_momentum: number | null;
				}>();
			assert.equal(results.length, count);
			assert.deepEqual(
				results,
				inputs.map(({ id }) => ({
					instrument_id: id,
					current_relative: current.get(id)?.relative_strength_percentile ?? null,
					current_momentum: current.get(id)?.momentum_percentile ?? null,
					prior_relative: prior.get(id)?.relative_strength_percentile ?? null,
					prior_momentum: prior.get(id)?.momentum_percentile ?? null
				}))
			);
			assert.deepEqual(
				await store.forPart(runKey, parts - 1),
				new Map(
					inputs
						.slice(-5)
						.map(({ id }) => [id, { current: current.get(id), previous: prior.get(id) }])
				)
			);
		}
	);
}
