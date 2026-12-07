import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { FeatureSnapshot } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import type {} from '../../apps/web/src/app.d.ts';
import { writeArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import {
	FixtureBacktestStore,
	parseFixtureHoldout
} from '../../apps/web/src/lib/server/v03/backtest.ts';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	loadAnalysisFixture,
	OFFLINE_FEATURE_VERSION
} from '../../apps/web/src/lib/server/v03/fixture.ts';
import { analysisApi } from '../../apps/web/src/lib/server/v03/http.ts';
import { AnalysisWorkspace } from '../../apps/web/src/lib/server/v03/workspace.ts';

test('persists a separate chronological replay, preserving an early breakout before a synthetic delisting', async (t) => {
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
	for (const migration of [
		'002_analysis_batch',
		'003_analysis_research',
		'005_analysis_outcomes',
		'020_analysis_source',
		'021_analysis_scope',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${migration}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			(migration === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	const fixture = await loadAnalysisFixture('JP');
	const decision = fixture.calendar[320];
	const priorDecision = fixture.calendar[319];
	const nextSession = fixture.calendar[321];
	const afterDelisting = fixture.calendar[326];
	const [{ instrument: survivingInEarlyRoster }, { instrument: delayedEvidence }] =
		fixture.histories;
	for (const { bars } of fixture.histories) {
		for (const bar of bars) bar.volume = 20_000_000;
	}
	fixture.histories[1].bars.find(({ session }) => session === priorDecision.date)!.availableAt =
		decision.closesAt;
	const snapshots = Object.fromEntries(
		fixture.histories.map(({ instrument, bars }, index) => {
			const relativeScore = index === fixture.histories.length - 2 ? 100 : index === 0 ? 50 : index;
			const history = bars
				.filter(({ session }) => session <= decision.date)
				.map((bar, day): FeatureSnapshot => {
					const features = {
						rvol_20: 2,
						donchian_high_20:
							bar.session === (index === 1 ? priorDecision.date : decision.date)
								? bar.close * 0.99
								: bar.close * 1.02,
						relative_strength_20: relativeScore,
						relative_strength_60: relativeScore,
						return_20_pct: 3 + index,
						return_60_pct: 5 + index
					};
					return {
						instrument_id: instrument.id,
						market: fixture.market,
						session: bar.session,
						available_at: bar.availableAt,
						feature_version: OFFLINE_FEATURE_VERSION,
						input_revision: `sha256:${String(day).padStart(64, '0')}`,
						price_basis: 'raw',
						features,
						validity: Object.fromEntries(Object.keys(features).map((key) => [key, true])),
						unavailable_reasons: {},
						quality_flags: []
					};
				});
			return [instrument.id, history];
		})
	);
	const workspace = new AnalysisWorkspace(db, bucket);
	const input = await writeArtifact(bucket, 'raw', fixture);
	const instrumentIds = fixture.histories.map(({ instrument }) => instrument.id);
	const run = await workspace.batch.enqueue({
		market: fixture.market,
		sessionDate: fixture.session,
		inputManifestHash: input.hash,
		manifestKey: input.key,
		inputCutoffAt: fixture.asOf,
		eligibleInstrumentIds: instrumentIds,
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: 'test-fixture-strategy'
	});
	const lease = await workspace.batch.claim(run.runKey);
	assert.ok(lease);
	const features = await writeArtifact(bucket, `features/${run.runKey}`, snapshots);
	assert.equal(
		(
			await workspace.batch.finish(run.runKey, lease.leaseToken, {
				completedInstrumentIds: instrumentIds,
				candidateCount: 0,
				result: {
					analysis: {
						market: fixture.market,
						session: fixture.session,
						strategy_version: run.strategyVersion,
						instruments: [],
						events: [],
						rankings: []
					},
					instruments: fixture.histories.map(({ instrument }) => instrument),
					historyKey: features.key,
					partitions: [],
					pagination: fixture.pagination
				}
			})
		)?.status,
		'complete'
	);
	const store = new FixtureBacktestStore(workspace);
	const early = await store.run(run.runKey, {
		historicalUniverse: true,
		endSession: nextSession.date
	});
	const later = await store.run(run.runKey, {
		historicalUniverse: true,
		endSession: afterDelisting.date
	});
	const legacy = await store.run(run.runKey, { endSession: afterDelisting.date });
	assert.equal(early.report.historicalUniverse?.delistedInstruments, 1);
	assert.equal(later.report.historicalUniverse?.delistedInstruments, 2);
	assert.equal(later.report.historicalUniverse?.maximumMembers, instrumentIds.length);
	assert.equal(later.report.historicalUniverse?.minimumMembers, instrumentIds.length - 1);
	assert.equal(legacy.report.historicalUniverse, undefined);
	assert.notEqual(legacy.id, later.id);
	const withHoldout = await store.run(run.runKey, {
		endSession: afterDelisting.date,
		historicalUniverse: false,
		holdout: {}
	});
	assert.ok(withHoldout.report.holdout);
	assert.deepEqual(withHoldout.report.historicalUniverse, later.report.historicalUniverse);
	assert.deepEqual(withHoldout.report.rows, later.report.rows);
	assert.deepEqual(withHoldout.report.holdout.settings, {
		firstSession: fixture.calendar[299].date,
		validationFrom: fixture.calendar[306].date,
		testFrom: fixture.calendar[313].date,
		lastSession: decision.date,
		embargoSessions: 2
	});
	assert.equal(withHoldout.report.holdout.scoreThreshold, 60);
	assert.notEqual(withHoldout.id, later.id);
	assert.deepEqual(await store.get(withHoldout.id), withHoldout);
	assert.deepEqual(
		await store.run(run.runKey, {
			endSession: afterDelisting.date,
			holdout: {
				testFrom: fixture.calendar[313].date,
				embargoSessions: 2,
				scoreThreshold: 60,
				validationFrom: fixture.calendar[306].date
			}
		}),
		withHoldout
	);

	const changedGap = await store.run(run.runKey, {
		endSession: afterDelisting.date,
		holdout: { embargoSessions: 3 }
	});
	assert.notEqual(changedGap.id, withHoldout.id);
	assert.equal(changedGap.report.holdout?.settings.embargoSessions, 3);
	assert.equal(changedGap.report.holdout?.scoreThreshold, 60);

	const post = analysisApi('POST');
	const createBacktest = (holdout: unknown) =>
		post({
			request: new Request('http://localhost/api/v1/analysis/backtests', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ runKey: run.runKey, endSession: afterDelisting.date, holdout })
			}),
			url: new URL('http://localhost/api/v1/analysis/backtests'),
			params: { path: 'backtests' },
			platform: { env: { DB: db, HISTORY: bucket } }
		} as unknown as Parameters<typeof post>[0]);
	const override = await createBacktest({
		validationFrom: fixture.calendar[306].date,
		testFrom: fixture.calendar[313].date,
		embargoSessions: 3,
		scoreThreshold: 75
	});
	assert.equal(override.status, 201);
	const changed = (await override.json()) as typeof withHoldout;
	assert.notEqual(changed.id, withHoldout.id);
	assert.equal(changed.report.holdout?.settings.embargoSessions, 3);
	assert.equal(changed.report.holdout?.scoreThreshold, 75);
	assert.equal(changed.report.scoreThreshold, 75);
	assert.deepEqual(await store.get(changed.id), changed);
	const inventory = await store.listHoldouts(run.runKey);
	assert.equal(inventory.older, null);
	assert.deepEqual(
		new Set(inventory.items.map(({ id }) => id)),
		new Set([withHoldout.id, changedGap.id, changed.id])
	);
	assert.ok(
		inventory.items.every(
			({ asOf, validationFrom, testFrom, costBps, slippageBps }) =>
				asOf === afterDelisting.closesAt &&
				validationFrom === fixture.calendar[306].date &&
				testFrom === fixture.calendar[313].date &&
				costBps === 10 &&
				slippageBps === 5
		)
	);
	assert.deepEqual(
		inventory.items.map(({ id, createdAt }) => [createdAt, id]),
		inventory.items
			.map(({ id, createdAt }) => [createdAt, id])
			.sort()
			.reverse()
	);
	await assert.rejects(store.listHoldouts(run.runKey, later.id), {
		code: 'invalid_holdout_cursor'
	});
	await assert.rejects(store.listHoldouts(run.runKey, 'invalid'), {
		code: 'invalid_holdout_cursor'
	});

	const get = analysisApi('GET');
	const getBacktests = (path: string, query = '') => {
		const url = new URL(`http://localhost/api/v1/analysis/${path}${query}`);
		return get({
			request: new Request(url),
			url,
			params: { path },
			platform: { env: { DB: db, HISTORY: bucket } }
		} as unknown as Parameters<typeof get>[0]);
	};
	const listed = await getBacktests('backtests', `?runKey=${run.runKey}`);
	assert.equal(listed.status, 200);
	assert.deepEqual(await listed.json(), inventory);
	assert.deepEqual(await (await getBacktests(`backtests/${withHoldout.id}`)).json(), withHoldout);
	const invalidCursor = await getBacktests(
		'backtests',
		`?runKey=${run.runKey}&before=${legacy.id}`
	);
	assert.equal(invalidCursor.status, 400);

	const seedHoldout = db.prepare(
		`INSERT INTO analysis_backtests (id, run_key, as_of, configuration_json, artifact_key, created_at)
		SELECT ?1, ?2, as_of, configuration_json, 'does-not-exist', '9999-12-01T00:00:00.000Z'
		FROM analysis_backtests WHERE id = ?3`
	);
	const additional = Array.from({ length: 20 }, (_, index) =>
		(index + 1).toString(16).padStart(64, '0')
	);
	await db.batch(additional.map((id) => seedHoldout.bind(id, run.runKey, withHoldout.id)));
	const firstPage = await store.listHoldouts(run.runKey);
	assert.deepEqual(
		firstPage.items.map(({ id }) => id),
		[...additional].reverse()
	);
	assert.equal(firstPage.older, additional[0]);
	const older = await getBacktests('backtests', `?runKey=${run.runKey}&before=${firstPage.older}`);
	assert.deepEqual(await older.json(), inventory);

	for (const invalid of [
		null,
		[],
		{ embargoSessions: '2' },
		{ scoreThreshold: 101 },
		{ validationFrom: fixture.calendar[298].date },
		{ validationFrom: fixture.calendar[302].date, embargoSessions: 3 },
		{ testFrom: afterDelisting.date },
		{ validationFrom: '2026-02-30' },
		{ validationFrom: '2026-03-01' }
	]) {
		const response = await createBacktest(invalid);
		assert.equal(response.status, 422, JSON.stringify(invalid));
		assert.equal(
			((await response.json()) as { error: { code: string } }).error.code,
			'invalid_holdout'
		);
	}
	assert.deepEqual(parseFixtureHoldout({ scoreThreshold: 0, embargoSessions: 0 }), {
		scoreThreshold: 0,
		embargoSessions: 0
	});
	assert.throws(() => parseFixtureHoldout({ scoreTreshold: 60 }), { code: 'invalid_holdout' });
	assert.deepEqual(await store.run(run.runKey, { endSession: afterDelisting.date }), legacy);
	const breakout = (result: typeof later, horizon: number) =>
		result.report.rows.find(
			(row) =>
				row.instrumentId === survivingInEarlyRoster.id &&
				row.observedDate === decision.date &&
				row.strategyId === 'breakout_20' &&
				row.horizon === horizon
		);
	assert.equal(breakout(early, 1)?.status, 'complete');
	assert.equal(breakout(early, 5)?.status, 'pending');
	assert.equal(breakout(later, 5)?.reason, 'delisted');
	assert.equal(breakout(later, 5)?.status, 'censored');
	assert.equal(breakout(later, 5)?.netDirectionalReturnPct, null);
	assert.equal(
		breakout(later, 5)?.dataRevision,
		snapshots[survivingInEarlyRoster.id].at(-1)?.input_revision
	);
	assert.equal(breakout(legacy, 5)?.status, 'complete');
	assert.ok(
		!later.report.rows.some(
			({ instrumentId, observedDate }) =>
				instrumentId === delayedEvidence.id && observedDate === priorDecision.date
		)
	);
	const rosterChangeSignal = ({
		instrumentId,
		observedDate,
		strategyId,
		direction
	}: (typeof later.report.rows)[number]) =>
		instrumentId === survivingInEarlyRoster.id &&
		observedDate === priorDecision.date &&
		strategyId === 'relative_strength' &&
		direction === 'bull';
	assert.ok(
		later.report.rows.some(rosterChangeSignal),
		'prior ranks still include the stock removed on this date'
	);
	assert.ok(!legacy.report.rows.some(rosterChangeSignal));
	assert.deepEqual(await store.get(later.id), later);
	const futureReview = fixture.calendar[327];
	await db
		.prepare(
			`INSERT INTO analysis_research
			(review_key, run_key, market, instrument_id, session_date, strategy_version, input_hash,
			 research_day, model_id, prompt_version, status, created_at, available_at)
			VALUES ('future-review', ?, ?, ?, ?, ?, 'synthetic', ?, 'fixture', 'fixture', 'complete', ?, ?)`
		)
		.bind(
			run.runKey,
			fixture.market,
			survivingInEarlyRoster.id,
			fixture.session,
			run.strategyVersion,
			futureReview.date,
			futureReview.closesAt,
			futureReview.closesAt
		)
		.run();
	assert.deepEqual(
		await store.run(run.runKey, { historicalUniverse: true, endSession: afterDelisting.date }),
		later,
		'a research review available after the outcome cutoff cannot change the historical report ID'
	);
	assert.deepEqual(await store.get(legacy.id), legacy);

	const original = await workspace.batch.getPublished(fixture.market, fixture.session);
	assert.ok(original);
	assert.deepEqual(await store.pinned(later.id, fixture.market, fixture.session), {
		backtest: later,
		publication: original
	});
	const corrected = await workspace.batch.enqueue({
		market: fixture.market,
		sessionDate: fixture.session,
		inputManifestHash: '9'.repeat(64),
		inputCutoffAt: new Date(Date.parse(fixture.asOf) + 1000).toISOString(),
		eligibleInstrumentIds: instrumentIds,
		featureVersion: run.featureVersion,
		strategyVersion: run.strategyVersion
	});
	const correctionLease = await workspace.batch.claim(corrected.runKey);
	assert.ok(correctionLease);
	await workspace.batch.finish(corrected.runKey, correctionLease.leaseToken, {
		completedInstrumentIds: instrumentIds,
		candidateCount: 0,
		result: { ...original.result, pagination: { requests: 1, complete: true } }
	});
	assert.equal(
		(await workspace.batch.getPublished(fixture.market, fixture.session))?.run.runKey,
		corrected.runKey
	);
	const foreignCursor = 'e'.repeat(64);
	await seedHoldout.bind(foreignCursor, corrected.runKey, withHoldout.id).run();
	await assert.rejects(store.listHoldouts(run.runKey, foreignCursor), {
		code: 'invalid_holdout_cursor'
	});
	const saved = { backtest: later, publication: { ...original, stale: true } };
	assert.deepEqual(await store.pinned(later.id, fixture.market, fixture.session), saved);
	assert.deepEqual(await store.pinned(later.id, fixture.market), saved);
	assert.equal(await store.pinned(later.id, 'US', fixture.session), null);
	assert.equal(await store.pinned(later.id, fixture.market, nextSession.date), null);
	assert.equal(await store.pinned('0'.repeat(64), fixture.market), null);

	const privateBatch = new AnalysisBatchStore(db, bucket, { source: 'private' });
	const privateRun = await privateBatch.enqueue({
		market: fixture.market,
		sessionDate: fixture.session,
		inputManifestHash: 'a'.repeat(64),
		inputCutoffAt: fixture.asOf,
		eligibleInstrumentIds: instrumentIds,
		featureVersion: run.featureVersion,
		strategyVersion: run.strategyVersion
	});
	const privateLease = await privateBatch.claim(privateRun.runKey);
	assert.ok(privateLease);
	assert.equal(
		(
			await privateBatch.finish(privateRun.runKey, privateLease.leaseToken, {
				completedInstrumentIds: instrumentIds,
				candidateCount: 0,
				result: original.result
			})
		)?.status,
		'complete'
	);
	const wrongScope = 'b'.repeat(64);
	await db
		.prepare(
			`INSERT INTO analysis_backtests (id, run_key, as_of, configuration_json, artifact_key, created_at)
			SELECT ?, ?, as_of, configuration_json, artifact_key, created_at FROM analysis_backtests WHERE id = ?`
		)
		.bind(wrongScope, privateRun.runKey, later.id)
		.run();
	assert.equal(await store.pinned(wrongScope, fixture.market, fixture.session), null);
});
