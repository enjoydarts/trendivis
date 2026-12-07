import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	readArtifact,
	sha256,
	writeArtifact
} from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { PrivateWatchlistHoldouts } from '../../apps/web/src/lib/server/v03/private-watchlist-holdouts.ts';
import { PrivateWatchlistCohorts } from '../../apps/web/src/lib/server/v03/private-watchlist-cohorts.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: R2Bucket;
let service: PrivateWatchlistCohorts;
let clock = Date.parse('2026-12-07T05:00:00.000Z');

const settings = {
	from: '2026-12-02',
	to: '2026-12-02',
	asOf: '2026-12-03T06:00:00Z',
	direction: 'all',
	scoreThreshold: 60,
	costBps: 10,
	slippageBps: 5
} as const;

function insertRun(
	key: string,
	publishedAt: string,
	{ source = 'private', scope = 'watchlist', market = 'JP', status = 'complete' } = {}
) {
	return db
		.prepare(
			`INSERT INTO analysis_runs (run_key, market, source, scope, session_date, input_manifest_hash,
			input_cutoff_at, feature_version, strategy_version, eligible_ids_json, eligible_count,
			status, published_at, created_at)
			VALUES (?1, ?2, ?3, ?4, '2026-12-01', 'original-manifest', ?5,
			'feature/1', 'strategy/1', '[]', 0, ?6, ?7, ?5)`
		)
		.bind(
			key,
			market,
			source,
			scope,
			publishedAt,
			status,
			status === 'complete' ? publishedAt : null
		);
}

function insertEvent(
	id: string,
	runKey: string,
	publishedAt: string,
	{
		score,
		direction = 'bull',
		manifestHash = 'original-manifest',
		instrumentId = 'jquants:10000'
	}: {
		score: number | null;
		direction?: 'bull' | 'bear';
		manifestHash?: string;
		instrumentId?: string;
	}
) {
	return db
		.prepare(
			`INSERT INTO private_watchlist_signals (
				event_id, instrument_id, first_run_key, first_published_at, event_json,
				first_input_manifest_hash, first_session_date
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '2026-12-01')`
		)
		.bind(
			id,
			instrumentId,
			runKey,
			publishedAt,
			JSON.stringify({
				event_id: id,
				instrument_id: instrumentId,
				event_date: '2026-12-01',
				observed_at: '2026-12-01T10:00:00.000Z',
				observed_date: '2026-12-01',
				strategy_id: 'signal/1',
				strategy_version: 'strategy/1',
				engine_version: 'engine/1',
				data_revision: 'bars/1',
				direction,
				score
			}),
			manifestHash
		);
}

function insertEvaluation(id: string, horizon: number, dueAt: string, evaluatedAt: string) {
	return db
		.prepare(
			`INSERT INTO private_watchlist_evaluations (event_id, horizon, calendar_coverage,
				entry_date, exit_date, due_at, status, outcome_json, artifact_key, evaluated_at)
			VALUES (?1, ?2, 'jpx', '2026-12-02', '2026-12-02', ?3, 'completed', ?4, ?5, ?6)`
		)
		.bind(
			id,
			horizon,
			dueAt,
			JSON.stringify({
				sessions: horizon,
				status: 'completed',
				reason: null,
				directionalReturnPct: 2.5,
				benchmarkExcessPct: 2,
				closeToClosePct: 3,
				mfePct: 5,
				maePct: -1
			}),
			`analysis-v03/private/watchlist/outcomes/${String(horizon).padStart(64, 'a')}.json.gz`,
			evaluatedAt
		);
}

before(async () => {
	db = await runtime.getD1Database('DB');
	({ HISTORY: bucket } = await runtime.getBindings<{ HISTORY: R2Bucket }>());
	for (const name of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'026_private_watchlist_research',
		'039_private_watchlist_cohorts',
		'040_private_research_availability',
		'043_private_watchlist_holdouts'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		const statements =
			name === '040_private_research_availability' ? sql.trim().split(/\n\s*\n/) : sql.split(';');
		await db.batch(
			statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement))
		);
	}
	service = new PrivateWatchlistCohorts(db, bucket, () => clock);
});

after(async () => {
	await runtime.dispose();
});

test('uses original private JP first publications and only evaluations available by the normalized cutoff', async () => {
	const midnight = '2026-12-01T15:00:00.000Z';
	const evening = '2026-12-02T14:59:59.999Z';
	const beforeMidnight = '2026-12-01T14:59:59.999Z';
	const nextMidnight = '2026-12-02T15:00:00.000Z';
	await db.batch([
		insertRun('first', midnight),
		insertRun('last', evening),
		insertRun('day-before', beforeMidnight),
		insertRun('day-after', nextMidnight),
		insertRun('later-revision', '2026-12-03T00:00:00.000Z'),
		insertRun('fixture', midnight, { source: 'fixture', scope: 'default' }),
		insertRun('single', midnight, { scope: 'default' }),
		insertRun('us-watchlist', midnight, { market: 'US' }),
		insertRun('unfinished', midnight, { status: 'queued' }),
		insertEvent('first-event', 'first', midnight, { score: 70 }),
		insertEvent('last-event', 'last', evening, { score: null, direction: 'bear' }),
		insertEvent('previous-day-event', 'day-before', beforeMidnight, { score: 100 }),
		insertEvent('following-day-event', 'day-after', nextMidnight, { score: 100 }),
		insertEvent('fixture-event', 'fixture', midnight, { score: 100 }),
		insertEvent('single-event', 'single', midnight, { score: 100 }),
		insertEvent('us-event', 'us-watchlist', midnight, { score: 100 }),
		insertEvent('unfinished-event', 'unfinished', midnight, { score: 100 }),
		insertEvent('mismatched-event', 'first', midnight, {
			score: 100,
			manifestHash: 'other-manifest'
		}),
		insertEvent('invalid-publication-event', 'first', evening, { score: 100 }),
		insertEvaluation('first-event', 1, '2026-12-02T06:00:00.000Z', '2026-12-02T06:10:00.000Z'),
		insertEvaluation('first-event', 20, '2026-12-05T00:00:00.000Z', '2026-12-03T03:00:00.000Z'),
		db.prepare(
			`INSERT INTO private_watchlist_run_signals VALUES ('first', 'first-event'), ('later-revision', 'first-event')`
		),
		db.prepare(`INSERT INTO analysis_publications (source, scope, market, run_sequence)
			SELECT source, scope, market, sequence FROM analysis_runs WHERE run_key = 'later-revision'`)
	]);
	const [report, duplicate] = await Promise.all([
		service.run(settings),
		service.run({
			...settings,
			asOf: '2026-12-03T06:00:00.000+00:00'
		})
	]);
	assert.deepEqual(duplicate, report);
	assert.equal(report.eventCount, 2);
	assert.equal(report.settings.asOf, '2026-12-03T06:00:00.000Z');
	const [baseline, scored] = report.cohorts;
	assert.equal(baseline.eventCount, 2);
	assert.equal(scored.eventCount, 1);
	assert.equal(baseline.horizons[0].pending, 1);
	assert.equal(baseline.horizons[0].meanNetPct, 2.35);
	assert.equal(baseline.horizons[0].meanNetBenchmarkExcessPct, 1.85);
	assert.equal(baseline.horizons[1].pending, 2);
	assert.deepEqual(report.versions, [
		{
			strategyId: 'signal/1',
			strategyVersion: 'strategy/1',
			engineVersion: 'engine/1',
			count: 2
		}
	]);
	const sourceKey = await db
		.prepare('SELECT source_key FROM private_watchlist_cohorts WHERE id = ?')
		.bind(report.id)
		.first<string>('source_key');
	assert.ok(sourceKey);
	const source = await readArtifact<{
		events: Array<{
			eventId: string;
			score: number | null;
			firstRunKey: string;
			outcomes: Array<{ sessions: number; artifactKey: string }>;
		}>;
	}>(bucket, sourceKey);
	assert.deepEqual(
		source.events.map(({ eventId, score, firstRunKey }) => [eventId, score, firstRunKey]),
		[
			['first-event', 70, 'first'],
			['last-event', null, 'last']
		]
	);
	assert.deepEqual(
		source.events[0].outcomes.map(({ sessions }) => sessions),
		[1]
	);
	assert.ok(source.events[0].outcomes[0].artifactKey);
	assert.deepEqual(source.events[1].outcomes, []);

	await insertEvaluation(
		'first-event',
		5,
		'2026-12-02T12:00:00.000Z',
		'2026-12-03T06:00:00.001Z'
	).run();
	const later = await service.run({ ...settings, asOf: '2026-12-03T06:00:00.001Z' });
	assert.equal(later.cohorts[0].horizons[1].completed, 1);
	assert.equal(later.eventCount, 2);
	assert.notEqual(later.sourceHash, report.sourceHash);
	const filtered = await service.run({ ...settings, direction: 'bear' });
	assert.equal(filtered.eventCount, 1);
	clock += 100;
	assert.deepEqual(await service.run(settings), report);
	assert.deepEqual(await service.get(report.id), report);
	const listed = (await service.list()).find(({ id }) => id === report.id);
	assert.deepEqual(listed, {
		id: report.id,
		createdAt: report.createdAt,
		eventCount: 2,
		settings: report.settings
	});
	assert.equal(await service.get('0'.repeat(64)), null);
});

test('validates dates and selects at most 5000 signals with evidence for every accepted outcome', async (t) => {
	for (const changes of [
		{ from: '2026-02-30' },
		{ asOf: '2026-12-07T05:00:01Z' },
		{ asOf: '2026-12-01T14:59:59.999Z' },
		{ asOf: '2026-12-03T15:00:00+09:00' },
		{ scoreThreshold: 101 },
		{ costBps: -1 },
		{ slippageBps: 1001 }
	]) {
		await assert.rejects(service.run({ ...settings, ...changes }), {
			code: 'invalid_cohort_settings'
		});
	}
	const empty = await service.run({
		...settings,
		asOf: '2026-12-01T15:00:00.000Z',
		direction: 'bear'
	});
	assert.equal(empty.eventCount, 0);
	const at = '2026-12-03T15:00:00.000Z';
	await insertRun('over-limit', at).run();
	await db
		.prepare(
			`WITH RECURSIVE numbers(n) AS (
		VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 5001
	)
	INSERT INTO private_watchlist_signals
		SELECT 'limit-' || n, 'jquants:10000', 'over-limit', ?1,
			json_object('direction', 'bull', 'score', 70, 'event_date', '2026-12-01',
				'observed_date', '2026-12-01', 'observed_at', '2026-12-01T10:00:00.000Z',
				'strategy_id', 'signal/1', 'strategy_version', 'strategy/1', 'engine_version', 'engine/1',
				'data_revision', 'bars/1'), 'original-manifest', '2026-12-01'
		FROM numbers`
		)
		.bind(at)
		.run();
	await assert.rejects(
		service.run({
			...settings,
			from: '2026-12-04',
			to: '2026-12-04',
			asOf: '2026-12-04T06:00:00.000Z'
		}),
		{ code: 'cohort_too_large' }
	);
	await db.batch([
		db.prepare("DELETE FROM private_watchlist_signals WHERE event_id = 'limit-5001'"),
		db.prepare(`WITH horizons(horizon, exit_date) AS (
			VALUES (1, '2026-12-04'), (5, '2026-12-10'), (20, '2027-01-08'), (60, '2027-03-05')
		)
		INSERT INTO private_watchlist_evaluations (event_id, horizon, calendar_coverage, entry_date,
			exit_date, due_at, status, outcome_json, artifact_key, evaluated_at)
		SELECT signal.event_id, horizon, 'jpx', '2026-12-04', exit_date, exit_date || 'T07:00:00.000Z',
			'completed', json_object('directionalReturnPct', 2.5, 'benchmarkExcessPct', 1.5,
				'closeToClosePct', 2.7, 'mfePct', 4.1, 'maePct', -0.8),
			'analysis-v03/private/watchlist/outcomes/' || printf('%064x', horizon) || '.json.gz',
			exit_date || 'T07:00:00.000Z'
		FROM private_watchlist_signals AS signal CROSS JOIN horizons WHERE first_run_key = 'over-limit'`)
	]);
	const asOf = '2027-03-08T06:00:00.000Z';
	const boundary = new PrivateWatchlistCohorts(db, bucket, () => Date.parse(asOf));
	const before = performance.now();
	const report = await boundary.run({
		...settings,
		asOf,
		from: '2026-12-04',
		to: '2026-12-04',
		direction: 'bull'
	});
	const elapsedMs = performance.now() - before;
	assert.equal(report.eventCount, 5000);
	assert.deepEqual(
		report.cohorts[0].horizons.map(({ completed }) => completed),
		[5000, 5000, 5000, 5000]
	);
	const sourceKey = await db
		.prepare('SELECT source_key FROM private_watchlist_cohorts WHERE id = ?')
		.bind(report.id)
		.first<string>('source_key');
	assert.ok(sourceKey);
	const source = await bucket.get(sourceKey);
	assert.ok(source);
	const stream = source.body.pipeThrough(new DecompressionStream('gzip'));
	const sourceBytes = (await new Response(stream).arrayBuffer()).byteLength;
	t.diagnostic(
		`5000 signals and 20000 settled outcomes: ${elapsedMs.toFixed(0)} ms, ${source.size} gzip bytes, ${sourceBytes} JSON bytes`
	);
});

test('checks the saved report digest before returning the immutable report', async () => {
	const report = await service.run({ ...settings, scoreThreshold: 22 });
	const key = await db
		.prepare('SELECT report_key FROM private_watchlist_cohorts WHERE id = ?')
		.bind(report.id)
		.first<string>('report_key');
	assert.ok(key);
	const gzip = new Blob(['{"changed":true}']).stream().pipeThrough(new CompressionStream('gzip'));
	await bucket.put(key, await new Response(gzip).arrayBuffer());
	await assert.rejects(service.get(report.id), /corrupted/i);
});

test('admits only strictly pre-open properly cited first-publication reviews and keeps pending outcomes', async () => {
	const original = 'review-origin';
	const correction = 'review-correction';
	const publication = '2026-12-05T06:00:00.000Z';
	const observedAt = '2026-12-01T10:00:00.000Z';
	const timelyAt = '2026-12-05T07:00:00.000Z';
	const entryOpen = '2026-12-07T00:00:00.000Z';
	const lateAt = '2026-12-07T00:00:00.001Z';
	const cutoff = '2026-12-07T04:00:00.000Z';
	const cases = [
		'timely',
		'mixed',
		'exact',
		'late',
		'correction',
		'uncited',
		'legacy',
		'mismatched_entry',
		'future',
		'below_threshold',
		'wrong_signal',
		'contradicting',
		'language_disagreement',
		'invalid_time_order'
	] as const;
	const instruments = Object.fromEntries(
		cases.map((name, index) => [name, `jquants:${20000 + index}`])
	);
	await db.batch([
		insertRun(original, publication),
		insertRun(correction, '2026-12-05T06:30:00.000Z'),
		...cases.map((name) =>
			insertEvent(`review-${name}`, original, publication, {
				score: name === 'below_threshold' ? 40 : 70,
				instrumentId: instruments[name]
			})
		),
		insertEvaluation('review-mismatched_entry', 1, '2026-12-07T03:00:00.000Z', cutoff)
	]);
	const insertReview = async (name: (typeof cases)[number]) => {
		const id = `review-${name}`;
		const input = {
			version: 1,
			runKey: original,
			market: 'JP',
			session: '2026-12-01',
			asOf: publication,
			publishedAt: publication,
			instrumentId: instruments[name],
			provider: 'jquants',
			manifestHash: 'original-manifest',
			featureVersion: 'feature/1',
			strategyVersion: 'strategy/1',
			inputRevision: 'bars/1',
			direction: 'bull',
			score: name === 'below_threshold' ? 40 : 70,
			evidence: [
				{
					id: `signal:${id}`,
					kind: 'signal',
					eventId: id,
					strategyId: 'signal/1',
					direction: 'bull',
					observedAt: name === 'wrong_signal' ? publication : observedAt
				}
			]
		};
		const assessment =
			name === 'mixed' ? 'mixed' : name === 'contradicting' ? 'contradicting' : 'supportive';
		const en = { assessment, evidence_ids: [`signal:${id}`], summary: 'private prose' };
		const ja = {
			...en,
			assessment: name === 'language_disagreement' ? 'mixed' : assessment,
			evidence_ids: name === 'uncited' ? [] : en.evidence_ids
		};
		const availableAt =
			name === 'legacy'
				? null
				: name === 'exact'
					? entryOpen
					: name === 'late'
						? lateAt
						: name === 'future'
							? '2026-12-07T04:00:00.001Z'
							: name === 'invalid_time_order'
								? '2026-12-05T05:59:59.999Z'
								: timelyAt;
		const outputHash = availableAt
			? await sha256(new TextEncoder().encode(JSON.stringify([en, ja])))
			: null;
		await db
			.prepare(
				`INSERT INTO private_research_reviews (run_key, instrument_id, market, session_date,
			strategy_version, input_hash, research_day, created_at, model_id, prompt_version, input_json,
			output_en_json, output_ja_json, available_at, availability_version, output_hash)
			VALUES (?1,?2,'JP','2026-12-01','strategy/1',?3,'2026-12-02',?4,
				'private-offline-mock-v1','technical-evidence-v1',?5,?6,?7,?8,?9,?10)`
			)
			.bind(
				name === 'correction' ? correction : original,
				instruments[name],
				'a'.repeat(64),
				'2026-12-05T05:00:00.000Z',
				JSON.stringify(input),
				JSON.stringify(en),
				JSON.stringify(ja),
				availableAt,
				availableAt ? 1 : null,
				outputHash
			)
			.run();
	};

	for (const name of cases) {
		if (name !== 'future') await insertReview(name);
	}
	const reportSettings = {
		...settings,
		from: '2026-12-05',
		to: '2026-12-05',
		asOf: cutoff,
		direction: 'bull'
	} as const;
	const report = await service.run(reportSettings);
	assert.deepEqual(report.offlineMock, {
		timelySupportive: 1,
		timelyOther: 2,
		late: 2,
		unverifiedEntry: 1,
		noVerifiedReview: 7
	});
	const reviewed = report.cohorts.find(({ kind }) => kind === 'trigger_score_ai');
	assert.equal(reviewed?.eventCount, 1);
	assert.ok(reviewed.horizons.every(({ pending }) => pending === 1));
	assert.equal(report.cohorts[0].eventCount, cases.length);
	await insertReview('future');
	assert.deepEqual(await service.run(reportSettings), report);
	assert.deepEqual(await service.get(report.id), report);
	const sourceKey = await db
		.prepare('SELECT source_key FROM private_watchlist_cohorts WHERE id = ?')
		.bind(report.id)
		.first<string>('source_key');
	assert.ok(sourceKey);
	const proof = await readArtifact<unknown>(bucket, sourceKey);
	const exported = JSON.stringify(proof);
	assert.ok(exported.includes(`signal:review-timely`));
	assert.ok(exported.includes(entryOpen));
	assert.equal(exported.includes('private prose'), false);
});

test('opens an immutable V1 report without inventing a mock cohort', async () => {
	const input = { ...settings, asOf: '2026-12-03T06:00:00.000Z' };
	const empty = await service.run({ ...input, to: '2026-12-01', from: '2026-12-01' });
	const source = await writeArtifact(bucket, 'private/watchlist/cohorts/source', {
		version: 1,
		events: []
	});
	const id = await sha256(
		new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				settings: input,
				sourceHash: source.hash
			})
		)
	);
	const legacy = {
		version: 1,
		id,
		settings: input,
		eventCount: 0,
		sourceHash: source.hash,
		cohorts: empty.cohorts.filter(({ kind }) => kind !== 'trigger_score_ai'),
		versions: []
	};
	const artifact = await writeArtifact(bucket, 'private/watchlist/cohorts/report', legacy);
	const createdAt = '2026-12-03T06:30:00.000Z';
	await db
		.prepare(
			`INSERT INTO private_watchlist_cohorts
		(id, created_at, settings_json, event_count, source_hash, source_key, report_key)
		VALUES (?, ?, ?, 0, ?, ?, ?)`
		)
		.bind(id, createdAt, JSON.stringify(input), source.hash, source.key, artifact.key)
		.run();
	const old = await service.get(id);
	const oldSource = await service.readSource(id);
	assert.equal(oldSource?.version, 1);
	assert.deepEqual(oldSource.events, []);
	assert.equal(old?.offlineMock, undefined);
	assert.deepEqual(old, {
		id,
		createdAt,
		settings: input,
		eventCount: 0,
		sourceHash: source.hash,
		cohorts: legacy.cohorts,
		versions: []
	});
});

test('saves a private holdout from its exact parent witnessed source and lists variants', async () => {
	const manifest = 'a'.repeat(64);
	const snapshot = 'b'.repeat(64);
	const parentSettings = {
		...settings,
		from: '2026-10-01',
		to: '2026-10-16',
		asOf: '2026-10-20T09:00:00.000Z',
		scoreThreshold: 70,
		costBps: 8,
		slippageBps: 4
	};
	const parentEvents = [
		{ id: 'holdout-first', date: '2026-10-02', rating: 80 },
		{ id: 'holdout-inexact', date: '2026-10-08', rating: 75 },
		{ id: 'holdout-final-after-close', date: '2026-10-16', rating: 65 }
	];
	for (const row of parentEvents) {
		const at = `${row.date}T08:00:00.000Z`;
		const runKey = `run-${row.id}`;
		const event = {
			event_id: row.id,
			instrument_id: 'jquants:10000',
			event_date: row.date,
			observed_at: `${row.date}T06:30:00.000Z`,
			observed_date: row.date,
			strategy_id: 'holdout-fixture',
			strategy_version: 'strategy/1',
			engine_version: 'engine/1',
			data_revision: 'bars/1',
			direction: 'bull',
			score: row.rating
		};
		await db.batch([
			db
				.prepare(
					`INSERT INTO analysis_runs (run_key, market, source, scope, session_date, input_manifest_hash,
				input_cutoff_at, feature_version, strategy_version, eligible_ids_json, eligible_count,
				status, published_at, created_at, snapshot_key, snapshot_sha256)
				VALUES (?1, 'JP','private','watchlist',?2,?3,?4,'feature/1','strategy/1','[]',0,'complete',?4,?4,'snapshot',?5)`
				)
				.bind(runKey, row.date, manifest, at, snapshot),
			db
				.prepare(
					`INSERT INTO private_watchlist_signals VALUES (?1, 'jquants:10000', ?2, ?3, ?4, ?5, ?6)`
				)
				.bind(row.id, runKey, at, JSON.stringify(event), manifest, row.date),
			db
				.prepare(
					`INSERT INTO private_watchlist_publication_witnesses (run_key,published_at,manifest_hash,snapshot_hash,witnessed_at)
				VALUES (?1,?2,?3,?4,?5)`
				)
				.bind(
					runKey,
					at,
					manifest,
					row.id.endsWith('inexact') ? 'c'.repeat(64) : snapshot,
					`${row.date}T08:01:00.000Z`
				)
		]);
	}
	const due = '2026-10-07T06:30:00.000Z';
	const evaluated = '2026-10-07T06:31:00.000Z';
	const key = `analysis-v03/private/watchlist/outcomes/${'d'.repeat(64)}.json.gz`;
	const outcomeJson = JSON.stringify({
		sessions: 1,
		status: 'completed',
		reason: null,
		directionalReturnPct: 2.5,
		benchmarkExcessPct: 2,
		closeToClosePct: 3,
		mfePct: 5,
		maePct: -1
	});
	await db.batch([
		db
			.prepare(
				`INSERT INTO private_watchlist_evaluations
			(event_id,horizon,calendar_coverage,entry_date,exit_date,due_at,status,outcome_json,artifact_key,evaluated_at)
			VALUES ('holdout-first',1,'jpx','2026-10-05','2026-10-05',?1,'completed',?2,?3,?4)`
			)
			.bind(due, outcomeJson, key, evaluated),
		db
			.prepare(
				`INSERT INTO private_watchlist_outcome_witnesses
			(event_id,horizon,entry_date,exit_date,due_at,evaluated_at,status,artifact_key,outcome_json,calendar_coverage,witnessed_at)
			VALUES ('holdout-first',1,'2026-10-05','2026-10-05',?1,?2,'completed',?3,?4,'jpx','2026-10-07T06:32:00.000Z')`
			)
			.bind(due, evaluated, key, outcomeJson)
	]);
	await db.batch([
		db
			.prepare(
				`INSERT INTO private_watchlist_evaluations
			(event_id,horizon,calendar_coverage,entry_date,exit_date,due_at,status,outcome_json,artifact_key,evaluated_at)
			VALUES ('holdout-first',5,'jpx','2026-10-05','2026-10-09','2026-10-11T06:30:00.000Z',
				'completed',?1,?2,'2026-10-11T06:31:00.000Z')`
			)
			.bind(outcomeJson.replace('"sessions":1', '"sessions":5'), key),
		db
			.prepare(
				`INSERT INTO private_watchlist_outcome_witnesses
			(event_id,horizon,entry_date,exit_date,due_at,evaluated_at,status,artifact_key,outcome_json,calendar_coverage,witnessed_at)
			SELECT event_id,horizon,entry_date,exit_date,due_at,evaluated_at,status,?1,outcome_json,calendar_coverage,'2026-10-11T06:32:00.000Z'
			FROM private_watchlist_evaluations WHERE event_id = 'holdout-first' AND horizon = 5`
			)
			.bind(`analysis-v03/private/watchlist/outcomes/${'e'.repeat(64)}.json.gz`)
	]);
	const parent = await service.run(parentSettings);
	assert.equal(parent.eventCount, 3);
	const source = await service.readSource(parent.id);
	assert.equal(source?.version, 3);
	assert.equal(source.events[0].publicationWitness?.witnessedAt, '2026-10-02T08:01:00.000Z');
	assert.equal(source.events[1].publicationWitness, null);
	assert.equal(source.events[0].outcomes[0].witnessedAt, '2026-10-07T06:32:00.000Z');
	assert.equal(source.events[0].outcomes[1].witnessedAt, null);
	assert.equal(source.events[0].outcomes[1].status, 'completed');
	const store = new PrivateWatchlistHoldouts(db, bucket, () => clock);
	const one = await store.run(parent.id, {
		validationFrom: '2026-10-08',
		testFrom: '2026-10-14',
		embargoSessions: 0
	});
	assert.equal(one.parentId, parent.id);
	assert.equal(one.sourceHash, parent.sourceHash);
	assert.match(one.calendarHash, /^[a-f0-9]{64}$/);
	assert.equal(one.evaluation.settings.firstSession, '2026-10-01');
	assert.equal(one.evaluation.settings.lastSession, '2026-10-16');
	assert.equal(one.evaluation.costBps, 8);
	assert.equal(one.evaluation.slippageBps, 4);
	assert.equal(one.evaluation.scoreThreshold, 70);
	assert.equal(one.evaluation.evidence.verified, 2);
	assert.equal(one.evaluation.evidence.unverifiedPublication, 1);
	assert.equal(one.evaluation.folds[0].cohorts[0].horizons[0].completed, 1);
	assert.equal(one.evaluation.folds[0].cohorts[0].horizons[1].purged, 1);
	assert.equal(one.evaluation.folds[2].cohorts[0].horizons[0].pending, 1);
	assert.deepEqual(await store.get(parent.id, one.id), one);
	assert.deepEqual(
		await store.run(parent.id, {
			testFrom: '2026-10-14',
			validationFrom: '2026-10-08',
			embargoSessions: 0
		}),
		one
	);
	const two = await store.run(parent.id, {
		validationFrom: '2026-10-08',
		testFrom: '2026-10-14',
		embargoSessions: 1
	});
	assert.notEqual(two.id, one.id);
	assert.equal(two.calendarHash, one.calendarHash);
	const variants = await store.list(parent.id);
	assert.deepEqual(new Set(variants.items.map(({ id }) => id)), new Set([one.id, two.id]));
	assert.deepEqual(await store.list(parent.id, variants.items[0].id), {
		items: [variants.items[1]],
		older: null
	});
	await assert.rejects(store.list(parent.id, 'e'.repeat(64)), {
		code: 'invalid_private_holdout_cursor'
	});
	assert.equal(await store.get('e'.repeat(64), one.id), null);
	await assert.rejects(store.run(parent.id, { testFrom: '2026-10-17' }), {
		code: 'invalid_private_holdout'
	});

	const legacySource = await writeArtifact(bucket, 'private/watchlist/cohorts/source', {
		version: 2,
		events: source.events
	});
	const legacyId = await sha256(
		new TextEncoder().encode(
			JSON.stringify({
				version: 2,
				settings: parent.settings,
				sourceHash: legacySource.hash
			})
		)
	);
	const { createdAt, ...legacyData } = parent;
	const legacyArtifact = await writeArtifact(bucket, 'private/watchlist/cohorts/report', {
		...legacyData,
		version: 2,
		id: legacyId,
		sourceHash: legacySource.hash
	});
	await db
		.prepare(
			`INSERT INTO private_watchlist_cohorts
		(id, created_at, settings_json, event_count, source_hash, source_key, report_key)
		VALUES (?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			legacyId,
			createdAt,
			JSON.stringify(parent.settings),
			parent.eventCount,
			legacySource.hash,
			legacySource.key,
			legacyArtifact.key
		)
		.run();
	const oldSource = await service.readSource(legacyId);
	assert.equal(oldSource?.version, 2);
	assert.equal(oldSource.events[0].publicationWitness, null);
	assert.equal(oldSource.events[0].outcomes[0].witnessedAt, null);
	const legacyHoldout = await store.run(legacyId, {
		validationFrom: '2026-10-08',
		testFrom: '2026-10-14',
		embargoSessions: 0
	});
	assert.equal(legacyHoldout.evaluation.evidence.verified, 0);
	assert.equal(legacyHoldout.evaluation.evidence.unverifiedPublication, 3);
	await assert.rejects(store.list(parent.id, legacyHoldout.id), {
		code: 'invalid_private_holdout_cursor'
	});

	await db
		.prepare("DELETE FROM private_watchlist_outcome_witnesses WHERE event_id = 'holdout-first'")
		.run();
	assert.deepEqual(
		await store.run(parent.id, {
			validationFrom: '2026-10-08',
			testFrom: '2026-10-14',
			embargoSessions: 0
		}),
		one
	);
	await db
		.prepare('UPDATE private_watchlist_cohorts SET source_key = ? WHERE id = ?')
		.bind(`analysis-v03/private/watchlist/cohorts/source/${'f'.repeat(64)}.json.gz`, parent.id)
		.run();
	await assert.rejects(service.readSource(parent.id), /source.*(?:integrity|match)/i);
});
