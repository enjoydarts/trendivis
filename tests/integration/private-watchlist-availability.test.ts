import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { PrivateWatchlistAvailability } from '../../apps/web/src/lib/server/v03/private-watchlist-availability.ts';

const publishedAt = '2026-08-03T08:20:00.000Z';
const dueAt = '2026-08-06T06:30:00.000Z';
const evaluatedAt = '2026-08-06T06:31:00.000Z';
const recoveredAt = '2026-08-06T09:00:00.000Z';
const manifest = 'a'.repeat(64);
const snapshot = 'b'.repeat(64);
const artifact = `analysis-v03/private/watchlist/outcomes/${'c'.repeat(64)}.json.gz`;

async function database(t: TestContext) {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default { fetch() { return new Response(null); } }',
		d1Databases: ['DB']
	});
	t.after(() => runtime.dispose());
	const db = await runtime.getD1Database('DB');
	for (const migration of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${migration}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((part) => part.trim())
				.map((part) => db.prepare(part))
		);
	}
	return db;
}

async function seedPublication(db: D1Database, run: string, event: string, evidence = manifest) {
	await db.batch([
		db
			.prepare(
				`INSERT INTO analysis_runs (run_key, market, source, scope, session_date, input_manifest_hash,
			input_cutoff_at, feature_version, strategy_version, eligible_ids_json, eligible_count, status, published_at,
			snapshot_key, snapshot_sha256, created_at) VALUES (?1, 'JP','private','watchlist','2026-08-03',?2,?3,'feature','strategy',
			'[]',0,'complete',?3,'synthetic-snapshot',?4,?3)`
			)
			.bind(run, manifest, publishedAt, snapshot),
		db
			.prepare(
				`INSERT INTO private_watchlist_signals (event_id,instrument_id,first_run_key,first_published_at,
			event_json,first_input_manifest_hash,first_session_date) VALUES (?1,'jquants:00010',?2,?3,'{}',?4,'2026-08-03')`
			)
			.bind(event, run, publishedAt, evidence)
	]);
}

async function seedEvaluation(db: D1Database, event: string, status: 'pending' | 'completed') {
	const complete = status === 'completed';
	await db
		.prepare(
			`INSERT INTO private_watchlist_evaluations (event_id,horizon,calendar_coverage,
		entry_date,exit_date,due_at,status,outcome_json,artifact_key,evaluated_at)
		VALUES (?,1,'2025-01-01/2026-12-31','2026-08-04','2026-08-04',?,?,?,?,?)`
		)
		.bind(
			event,
			dueAt,
			status,
			complete ? '{"status":"completed","directionalReturnPct":2}' : null,
			complete ? artifact : null,
			complete ? evaluatedAt : null
		)
		.run();
}

test('witnesses the exact committed JP publication and holds its earliest saved proof', async (t) => {
	const db = await database(t);
	const early = new PrivateWatchlistAvailability(db, () => Date.parse(publishedAt) - 1000);
	assert.equal(await early.publication('origin'), false);
	await seedPublication(db, 'wrong', 'wrong-event', 'd'.repeat(64));
	assert.equal(await early.publication('wrong'), false);
	await seedPublication(db, 'origin', 'event');
	assert.equal(await early.publication('origin'), true);
	assert.equal(
		await new PrivateWatchlistAvailability(db, () => Date.parse(recoveredAt)).publication('origin'),
		false
	);
	assert.deepEqual(
		await db
			.prepare(
				`SELECT run_key,published_at,manifest_hash,snapshot_hash,witnessed_at
		FROM private_watchlist_publication_witnesses`
			)
			.first(),
		{
			run_key: 'origin',
			published_at: publishedAt,
			manifest_hash: manifest,
			snapshot_hash: snapshot,
			witnessed_at: publishedAt
		}
	);
});

test('recovery witnesses only completed outcomes from the time they are confirmed', async (t) => {
	const db = await database(t);
	await seedPublication(db, 'origin', 'pending');
	await seedPublication(db, 'finished', 'finished-event');
	await seedEvaluation(db, 'pending', 'pending');
	await seedEvaluation(db, 'finished-event', 'completed');
	const witnesses = new PrivateWatchlistAvailability(db, () => Date.parse(recoveredAt));
	assert.equal(await witnesses.outcome('pending', 1, artifact), false);
	assert.equal(await witnesses.outcome('finished-event', 1, `${artifact}.incorrect`), false);
	assert.deepEqual(await witnesses.reconcile(), { publications: 2, outcomes: 1 });
	assert.deepEqual(await witnesses.reconcile(), { publications: 0, outcomes: 0 });
	assert.deepEqual(
		await db
			.prepare(
				`SELECT event_id,horizon,due_at,evaluated_at,artifact_key,
		outcome_json,witnessed_at FROM private_watchlist_outcome_witnesses`
			)
			.first(),
		{
			event_id: 'finished-event',
			horizon: 1,
			due_at: dueAt,
			evaluated_at: evaluatedAt,
			artifact_key: artifact,
			outcome_json: '{"status":"completed","directionalReturnPct":2}',
			witnessed_at: recoveredAt
		}
	);
});

test('a same-token completion replay repairs a lost publication witness', async (t) => {
	const db = await database(t);
	await seedPublication(db, 'origin', 'event');
	await db
		.prepare('UPDATE analysis_runs SET completion_token = ? WHERE run_key = ?')
		.bind('lease-token', 'origin')
		.run();
	const settled = new AnalysisBatchStore(db, {} as R2Bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => Date.parse(recoveredAt)
	});
	assert.equal(await settled.getCompletedAttempt('origin', 'wrong-token'), null);
	const witness = db
		.prepare('SELECT witnessed_at FROM private_watchlist_publication_witnesses WHERE run_key = ?')
		.bind('origin');
	assert.equal(await witness.first(), null);
	assert.equal((await settled.getCompletedAttempt('origin', 'lease-token'))?.status, 'complete');
	assert.equal(await witness.first('witnessed_at'), recoveredAt);
});
