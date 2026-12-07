import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { summarizeV03ProspectiveCohorts } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { sha256, writeArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import {
	PrivateWatchlistCohorts,
	type PrivateCohortSettings,
	type PrivateCohortSourceEvent,
	type PrivateCohortSourceOutcome
} from '../../apps/web/src/lib/server/v03/private-watchlist-cohorts.ts';
import { PrivateWatchlistPerformance } from '../../apps/web/src/lib/server/v03/private-watchlist-performance.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const settings: PrivateCohortSettings = {
	from: '2026-01-01',
	to: '2026-04-30',
	asOf: '2026-05-01T06:00:00.000000Z',
	direction: 'all',
	scoreThreshold: 60,
	costBps: 10,
	slippageBps: 5
};
let db: D1Database;
let bucket: R2Bucket;

before(async () => {
	db = await runtime.getD1Database('DB');
	({ HISTORY: bucket } = await runtime.getBindings<{ HISTORY: R2Bucket }>());
	for (const name of [
		'002_analysis_batch',
		'027_private_watchlist_outcomes',
		'039_private_watchlist_cohorts'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((entry) => entry.trim())
				.map((entry) => db.prepare(entry))
		);
	}
});
after(async () => runtime.dispose());

function result(
	status: PrivateCohortSourceOutcome['status'],
	directional?: number,
	benchmark?: number,
	sessions: PrivateCohortSourceOutcome['sessions'] = 1
): PrivateCohortSourceOutcome {
	return {
		sessions,
		status,
		reason: null,
		entryDate: '2026-04-02',
		exitDate: '2026-04-02',
		dueAt: '2026-04-02T06:30:00.000000Z',
		evaluatedAt: '2026-04-02T06:31:00.000000Z',
		witnessedAt: '2026-04-02T06:32:00.000000Z',
		calendarCoverage: 'synthetic',
		artifactKey: 'synthetic-private-artifact',
		directionalReturnPct: directional ?? null,
		benchmarkExcessPct: benchmark ?? null,
		closeToClosePct: null,
		mfePct: null,
		maePct: null
	};
}

function signal(
	eventId: string,
	firstPublishedAt: string,
	values: Partial<PrivateCohortSourceEvent> = {}
): PrivateCohortSourceEvent {
	return {
		eventId,
		firstPublishedAt,
		score: 61,
		instrumentId: 'jquants:72030',
		firstRunKey: 'a'.repeat(64),
		firstSessionDate: firstPublishedAt.slice(0, 10),
		inputManifestHash: 'b'.repeat(64),
		inputCutoffAt: firstPublishedAt,
		featureVersion: 'synthetic-features',
		strategyId: 'breakout_20',
		strategyVersion: 'synthetic-strategy',
		engineVersion: 'synthetic-engine',
		dataRevision: 'private-revision',
		direction: 'bull',
		eventDate: firstPublishedAt.slice(0, 10),
		observedDate: firstPublishedAt.slice(0, 10),
		observedAt: firstPublishedAt,
		publicationWitness: null,
		outcomes: [],
		...values
	};
}

async function save(
	events: PrivateCohortSourceEvent[],
	version: 1 | 2 | 3 = 3,
	override: Partial<PrivateCohortSettings> = {},
	reportEvents = events
) {
	const selected = { ...settings, ...override };
	const source = await writeArtifact(bucket, 'private/watchlist/cohorts/source', {
		version,
		events
	});
	const id = await sha256(
		new TextEncoder().encode(
			JSON.stringify({ version, settings: selected, sourceHash: source.hash })
		)
	);
	const report = await writeArtifact(bucket, 'private/watchlist/cohorts/report', {
		version: version === 3 ? 2 : version,
		id,
		settings: selected,
		eventCount: events.length,
		sourceHash: source.hash,
		cohorts: summarizeV03ProspectiveCohorts(reportEvents, selected),
		versions: [],
		...(version === 1
			? {}
			: {
					offlineMock: {
						timelySupportive: 1,
						timelyOther: 0,
						late: 0,
						unverifiedEntry: 0,
						noVerifiedReview: 0
					}
				})
	});
	await db
		.prepare(
			`INSERT INTO private_watchlist_cohorts
		(id,created_at,settings_json,event_count,source_hash,source_key,report_key)
		VALUES (?1,?2,?3,?4,?5,?6,?7)`
		)
		.bind(
			id,
			'2026-05-02T06:00:00.000Z',
			JSON.stringify(selected),
			events.length,
			source.hash,
			source.key,
			report.key
		)
		.run();
	return id;
}

const reviewed = signal('synthetic-reviewed', '2026-01-31T14:59:00.000000Z', {
	score: 60,
	offlineMockReviewSupport: true,
	offlineMockReview: {
		availableAt: '2026-02-01T01:01:00.000000Z',
		policyStatus: 'offline_mock',
		modelId: 'synthetic-model',
		promptVersion: 'synthetic-prompt',
		inputHash: 'e'.repeat(64),
		outputHash: 'f'.repeat(64),
		assessment: 'supportive',
		evidenceId: 'synthetic-proof',
		result: 'timelySupportive',
		entryOpen: '2026-02-02T00:00:00.000000Z',
		calendarCoverage: 'synthetic'
	},
	outcomes: [result('completed', 5, 2), result('completed', 2, 1, 5)]
});

test('reuses frozen cohort math, filters registered rules and horizons, and buckets first publication in JST', async () => {
	const events = [
		reviewed,
		signal('synthetic-no-benchmark', '2026-01-31T15:01:00.000000Z', {
			score: 59.9,
			outcomes: [result('completed', -1)]
		}),
		signal('synthetic-other-rule', '2026-01-31T15:02:00.000000Z', {
			score: 60,
			strategyId: 'relative_strength',
			outcomes: [result('unfilled')]
		}),
		signal('synthetic-missing', '2026-03-31T15:01:00.000000Z', { outcomes: [result('missing')] }),
		signal('synthetic-censored', '2026-03-31T15:01:00.000000Z', { outcomes: [result('censored')] }),
		signal('synthetic-pending', '2026-03-31T15:02:00.000000Z')
	];
	const parentId = await save(events);
	const cohort = await new PrivateWatchlistCohorts(db, bucket).get(parentId);
	const service = new PrivateWatchlistPerformance(db, bucket);
	const all = await service.get(parentId);
	assert.ok(all && cohort);
	assert.equal(all.strategy, null);
	assert.equal(all.horizon, 1);
	assert.deepEqual(all.strategies, ['breakout_20', 'relative_strength']);
	assert.equal(all.reviewAvailable, true);
	assert.deepEqual(
		all.cohorts,
		cohort.cohorts.map(({ kind, eventCount, horizons }) => ({
			kind,
			eventCount,
			outcome: horizons[0]
		}))
	);
	assert.deepEqual(
		all.months.map(({ month }) => month),
		['2026-01', '2026-02', '2026-04']
	);
	assert.equal(all.months[0].cohorts[0].meanNetPct, 4.85);
	assert.equal(all.months[0].cohorts[0].meanNetBenchmarkExcessPct, 1.85);
	assert.equal(all.months[1].cohorts[0].completed, 1);
	assert.equal(all.months[1].cohorts[0].benchmarkCount, 0);
	assert.equal(all.months[1].cohorts[0].meanNetBenchmarkExcessPct, null);
	assert.equal(all.months[2].cohorts[0].completed, 0);
	assert.equal(all.months[2].cohorts[0].meanNetPct, null);
	assert.doesNotMatch(
		JSON.stringify(all),
		/synthetic-reviewed|jquants:72030|private-revision|synthetic-model/
	);

	const five = await service.get(parentId, { strategy: 'breakout_20', horizon: 5 });
	assert.ok(five);
	assert.equal(five.cohorts[0].eventCount, 5);
	assert.equal(five.cohorts[0].outcome.pending, 4);
	assert.equal(five.cohorts[2].outcome.meanNetPct, 1.85);
	const relative = await service.get(parentId, { strategy: 'relative_strength' });
	assert.equal(relative?.cohorts[0].outcome.unfilled, 1);
	assert.deepEqual(
		relative?.months.map(({ month }) => month),
		['2026-02']
	);
	const onlyBreakouts = await save([reviewed], 3, { direction: 'bull' });
	await assert.rejects(service.get(onlyBreakouts, { strategy: 'relative_strength' }), {
		status: 400,
		code: 'invalid_performance_filter'
	});
	await assert.rejects(service.get(parentId, { strategy: '<unknown>' }), {
		status: 400,
		code: 'invalid_performance_filter'
	});
	assert.equal(await service.get('f'.repeat(64)), null);
});

test('keeps historical review availability and publication cutoff rules without double-counting', async () => {
	const service = new PrivateWatchlistPerformance(db, bucket);
	const legacyV1 = await save([reviewed], 1);
	const legacyV2 = await save([reviewed], 2);
	const before = await service.get(legacyV1);
	const after = await service.get(legacyV2);
	assert.equal(before?.reviewAvailable, false);
	assert.equal(before?.cohorts[2].eventCount, 0);
	assert.equal(after?.reviewAvailable, true);
	assert.equal(after?.cohorts[2].eventCount, 1);
	assert.equal(after?.cohorts[2].outcome.meanNetPct, 4.85);

	const beyondCutoff = signal('synthetic-too-late', '2026-03-31T15:01:00.000000Z', {
		outcomes: [{ ...result('completed', 99, 63), evaluatedAt: '2026-05-01T06:00:00.000001Z' }]
	});
	const pinned = await save([reviewed, beyondCutoff]);
	const performance = await service.get(pinned);
	assert.equal(performance?.cohorts[0].outcome.completed, 1);
	assert.equal(performance?.cohorts[0].outcome.pending, 1);
	assert.equal(performance?.cohorts[0].outcome.meanNetPct, 4.85);
	const exact = await save([
		{ ...beyondCutoff, outcomes: [{ ...beyondCutoff.outcomes[0], evaluatedAt: settings.asOf }] }
	]);
	const inclusive = await service.get(exact);
	assert.equal(inclusive?.cohorts[0].outcome.completed, 1);
	assert.equal(inclusive?.cohorts[0].outcome.meanNetPct, 98.85);

	const lateReview: PrivateCohortSourceEvent = {
		...reviewed,
		eventId: 'synthetic-late-proof',
		offlineMockReview: {
			...reviewed.offlineMockReview!,
			availableAt: reviewed.offlineMockReview!.entryOpen!
		}
	};
	const late = await service.get(await save([lateReview]));
	assert.equal(late?.cohorts[2].eventCount, 0);
});

test('rejects duplicate frozen IDs even when selecting only one of their strategies', async () => {
	const duplicate = { ...reviewed, strategyId: 'relative_strength' };
	const parentId = await save([reviewed, duplicate], 3, {}, [reviewed]);
	const service = new PrivateWatchlistPerformance(db, bucket);
	await assert.rejects(
		service.get(parentId, { strategy: 'relative_strength' }),
		/Invalid first-publication evidence/
	);
});
