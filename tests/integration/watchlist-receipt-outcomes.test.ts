import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { WatchlistChunkResultStore } from '../../apps/web/src/lib/server/v03/watchlist-chunk-results.ts';
import { WatchlistReceiptOutcomeStore } from '../../apps/web/src/lib/server/v03/watchlist-receipt-outcomes.ts';

const sessionDate = '2026-09-18';
const instruments = Array.from({ length: 7 }, (_, index) => `jquants:${10000 + index * 10}`);
const expected = (ids: string[], completed: string[], failures: Record<string, string> = {}) => ({
	expectedInstrumentIds: ids,
	completedInstrumentIds: completed,
	failures
});

async function fixture(t: TestContext) {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {};',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const { DB: db, HISTORY: bucket } = await runtime.getBindings<{
		DB: D1Database;
		HISTORY: R2Bucket;
	}>();
	for (const name of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'038_watchlist_receipt_outcomes'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	let clock = Date.parse(`${sessionDate}T09:00:00.000Z`);
	const now = () => clock;
	const batch = new AnalysisBatchStore(db, bucket, { source: 'private', scope: 'watchlist', now });
	const run = await batch.enqueue({
		market: 'JP',
		sessionDate,
		inputManifestHash: 'a'.repeat(64),
		eligibleInstrumentIds: instruments,
		featureVersion: 'fixture',
		strategyVersion: 'fixture'
	});
	let lease = await batch.claim(run.runKey);
	assert.ok(lease);
	const results = new WatchlistChunkResultStore(db, { now });
	const outcomes = new WatchlistReceiptOutcomeStore(db);
	return {
		db,
		runKey: run.runKey,
		outcomes,
		save: async (partIndex: number, hash: string, failed: boolean) => {
			assert.ok(lease);
			const result = await results.save(
				run.runKey,
				lease.leaseToken,
				partIndex,
				hash.repeat(64),
				failed
			);
			assert.equal(result.status, 'saved');
			return result.part;
		},
		retry: async () => {
			assert.ok(lease);
			assert.equal(
				(await batch.fail(run.runKey, lease.leaseToken, 'fixture_partial'))?.status,
				'failed'
			);
			assert.equal((await batch.retry(run.runKey))?.status, 'queued');
			clock += 10_000;
			lease = await batch.claim(run.runKey);
			assert.equal(lease?.run.attempts, 2);
		},
		rows: async () =>
			(
				await db
					.prepare(
						`SELECT part_index AS partIndex, attempt, instrument_id AS instrumentId,
			failure_reason AS failureReason FROM watchlist_receipt_instrument_outcomes WHERE run_key = ?
			ORDER BY part_index, attempt, instrument_id`
					)
					.bind(run.runKey)
					.all()
			).results
	};
}

test('records immutable per-symbol outcomes from the exact verified receipt and membership', async (t) => {
	const { db, runKey, outcomes, rows, save } = await fixture(t);
	const [good, bad, unrelated] = instruments;
	const receipt = await save(0, 'b', true);
	const submitted = expected([good, bad], [good], { [bad]: 'feature_input_invalid' });
	await assert.rejects(
		outcomes.stage(runKey, { ...receipt, artifactHash: 'c'.repeat(64) }, submitted)
	);
	await assert.rejects(outcomes.stage(runKey, { ...receipt, attempt: 2 }, submitted));
	await assert.rejects(
		outcomes.stage(
			runKey,
			receipt,
			expected([good, bad], [unrelated], { [bad]: 'feature_input_invalid' })
		)
	);
	await assert.rejects(outcomes.stage(runKey, receipt, expected([good, bad], [good, bad])));
	await assert.rejects(outcomes.stage(runKey, receipt, expected([good, bad], [good])));
	await assert.rejects(
		outcomes.stage(
			runKey,
			receipt,
			expected([good, bad], [good], { [good]: 'feature_input_invalid' })
		)
	);
	await assert.rejects(
		outcomes.stage(
			runKey,
			receipt,
			expected([good, 'jquants:99990'], [good], { 'jquants:99990': 'feature_input_invalid' })
		)
	);
	await assert.rejects(
		outcomes.stage(runKey, receipt, expected([good, bad], [good], { [bad]: 'x'.repeat(65) }))
	);
	assert.equal(
		await db.prepare('SELECT count(*) FROM watchlist_receipt_outcome_summaries').first('count(*)'),
		0
	);
	assert.equal(await outcomes.has(runKey, receipt), false);

	await outcomes.stage(runKey, receipt, submitted);
	await outcomes.stage(
		runKey,
		receipt,
		expected([bad, good], [good], { [bad]: 'feature_input_invalid' })
	);
	const stored = [
		{ partIndex: 0, attempt: 1, instrumentId: good, failureReason: null },
		{ partIndex: 0, attempt: 1, instrumentId: bad, failureReason: 'feature_input_invalid' }
	];
	assert.deepEqual(await rows(), stored);
	assert.equal(await outcomes.has(runKey, receipt), true);
	assert.equal(await outcomes.has(runKey, { ...receipt, artifactHash: 'c'.repeat(64) }), false);
	await assert.rejects(
		outcomes.stage(
			runKey,
			receipt,
			expected([good, bad], [bad], { [good]: 'feature_input_invalid' })
		)
	);
	assert.deepEqual(await rows(), stored);
	assert.deepEqual(await outcomes.missingParts(runKey, 1, 1), { parts: [], remaining: 0 });

	await db
		.prepare(
			`DELETE FROM watchlist_receipt_instrument_outcomes
		WHERE run_key = ? AND part_index = 0 AND attempt = 1 AND instrument_id = ?`
		)
		.bind(runKey, bad)
		.run();
	assert.equal(await outcomes.has(runKey, receipt), false);
	assert.deepEqual(await outcomes.missingParts(runKey, 1, 1), { parts: [receipt], remaining: 1 });
	await outcomes.stage(runKey, receipt, submitted);
	assert.deepEqual(await rows(), stored);
});

test('recovers missing summaries in bounded order for retained success and the current attempt only', async (t) => {
	const { runKey, outcomes, rows, save, retry } = await fixture(t);
	const retained = await save(0, 'd', false);
	const previousFailed = await save(1, 'e', true);
	await outcomes.stage(
		runKey,
		previousFailed,
		expected([instruments[1]], [], { [instruments[1]]: 'feature_input_invalid' })
	);
	await retry();
	assert.deepEqual(await outcomes.missingParts(runKey, 2, 7), { parts: [retained], remaining: 1 });
	const replacements = [];
	for (let partIndex = 1; partIndex < 7; partIndex++) {
		replacements.push(await save(partIndex, String(partIndex), partIndex % 2 === 0));
	}
	const current = [retained, ...replacements];
	assert.deepEqual(await outcomes.missingParts(runKey, 2, 7), {
		parts: current.slice(0, 4),
		remaining: 7
	});
	for (const receipt of current) {
		const id = instruments[receipt.partIndex];
		await outcomes.stage(
			runKey,
			receipt,
			receipt.failed ? expected([id], [], { [id]: 'feature_input_invalid' }) : expected([id], [id])
		);
		const remaining = current.slice(receipt.partIndex + 1);
		assert.deepEqual(await outcomes.missingParts(runKey, 2, 7), {
			parts: remaining.slice(0, 4),
			remaining: remaining.length
		});
	}
	assert.deepEqual(
		(await rows()).filter(({ partIndex }) => partIndex === 1),
		[
			{
				partIndex: 1,
				attempt: 1,
				instrumentId: instruments[1],
				failureReason: 'feature_input_invalid'
			},
			{ partIndex: 1, attempt: 2, instrumentId: instruments[1], failureReason: null }
		]
	);
});
