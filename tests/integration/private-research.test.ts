import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Instrument, Market } from '@trendivis/contracts';
import type { V03InstrumentAnalysis, V03RankedCandidate } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import {
	AnalysisBatchStore,
	type AnalysisSource,
	type AnalysisScope
} from '../../apps/web/src/lib/server/v03/batch.ts';
import { PrivateResearchWorkspace } from '../../apps/web/src/lib/server/v03/private-research.ts';
import {
	buildPrivateResearchInput,
	mockPrivateResearch
} from '../../apps/web/src/lib/server/v03/private-research-report.ts';
import type { ChunkedWatchlistPublication } from '../../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';
import { WatchlistPublicationReader } from '../../apps/web/src/lib/server/v03/watchlist-publication.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default {};',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let now = new Date('2026-12-07T08:00:00Z');
let research: PrivateResearchWorkspace;
const session = '2026-12-04';
const cutoff = '2026-12-04T07:00:00.000Z';
const featureVersion = 'test-features/1';
const strategyVersion = 'test-strategy/1';
const ids = Array.from({ length: 9 }, (_, index) => `jquants:${15000 + index * 10}`);

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const filename of [
		'002_analysis_batch.sql',
		'003_analysis_research.sql',
		'020_analysis_source.sql',
		'021_analysis_scope.sql',
		'025_watchlist_chunk_results.sql',
		'026_private_watchlist_research.sql',
		'032_watchlist_rank_values.sql',
		'033_watchlist_ranked_parts.sql',
		'035_watchlist_ranking_index.sql',
		'036_watchlist_publication_reads.sql',
		'040_private_research_availability.sql',
		'056_private_analysis_artifact_intents.sql'
	]) {
		const migration = await readFile(
			new URL(`../../migrations/${filename}`, import.meta.url),
			'utf8'
		);
		const statements =
			filename === '040_private_research_availability.sql' ||
			filename === '056_private_analysis_artifact_intents.sql'
				? migration.split(/\n\s*\n/)
				: migration.split(';');
		await db.batch(statements.filter((sql) => sql.trim()).map((sql) => db.prepare(sql)));
	}
	research = new PrivateResearchWorkspace(db, bucket, { now: () => now });
});

after(async () => {
	await runtime.dispose();
});

function instrument(id: string, asset: Instrument['asset'] = 'stock'): Instrument {
	return {
		id,
		provider: 'jquants',
		symbol: id.slice('jquants:'.length),
		name: `Synthetic ${id}`,
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset
	};
}

async function publish(
	revision: string,
	options: {
		source?: AnalysisSource;
		scope?: AnalysisScope;
		market?: Market;
		partial?: boolean;
		instrumentIds?: readonly string[];
		missingEvidenceIds?: readonly string[];
		strategyVersion?: string;
		inputCutoffAt?: string;
	} = {}
) {
	const market = options.market ?? 'JP';
	const batch = new AnalysisBatchStore<ChunkedWatchlistPublication>(db, bucket, {
		source: options.source ?? 'private',
		scope: options.scope ?? (options.source ? 'default' : 'watchlist'),
		now: () => now.valueOf()
	});
	const eligibleIds = options.instrumentIds ?? ids;
	const strategy = options.strategyVersion ?? strategyVersion;
	const dataRevision = `sha256:${revision.repeat(64)}`;
	const completedIds = options.partial ? eligibleIds.slice(0, -1) : eligibleIds;
	const rankings: V03RankedCandidate[] = completedIds.map((id, index) => ({
		instrument_id: id,
		market,
		session,
		direction: index === 8 ? 'conflict' : 'bull',
		score: index === 7 ? 73 : index >= 4 ? 83 : 92,
		grade: index === 7 ? 'B' : index >= 4 ? 'A' : 'S',
		event_ids: [`${id}:breakout_20:${session}`],
		strategy_ids: ['breakout_20'],
		research_eligible: index !== 8,
		rank: index + 1
	}));
	const instruments: V03InstrumentAnalysis[] = rankings.map((candidate) => ({
		instrument_id: candidate.instrument_id,
		snapshot: {
			instrument_id: candidate.instrument_id,
			market,
			session,
			available_at: cutoff,
			feature_version: featureVersion,
			input_revision: dataRevision,
			price_basis: 'raw',
			features: { rsi_14: 64, adx_14: 32, atr_pct: 3 },
			validity: { rsi_14: true, adx_14: true, atr_pct: true },
			unavailable_reasons: {},
			quality_flags: []
		},
		eligibility: { status: 'eligible', median_turnover: 100_000_000, reason: null },
		candidate,
		scores: {
			bull: {
				status: 'scored',
				score: candidate.score,
				grade: candidate.grade,
				groups: { trend: 25, momentum: 20, volume: 20, structure: 20, relative: 15 },
				penalty: 0,
				missing: []
			},
			bear: {
				status: 'unscorable',
				score: null,
				grade: null,
				groups: null,
				penalty: null,
				missing: []
			}
		},
		ranks: { relative_strength_percentile: null, momentum_percentile: null }
	}));
	const run = await batch.enqueue({
		market,
		sessionDate: session,
		inputCutoffAt: options.inputCutoffAt ?? cutoff,
		inputManifestHash: revision.repeat(64),
		featureVersion,
		strategyVersion: strategy,
		eligibleInstrumentIds: eligibleIds
	});
	const lease = await batch.claim(run.runKey);
	assert.ok(lease);
	const output = {
		completedInstrumentIds: completedIds,
		candidateCount: rankings.length,
		result: {
			analysis: {
				market,
				session,
				strategy_version: strategy,
				instruments,
				rankings,
				events: rankings
					.filter(
						({ direction, instrument_id }) =>
							direction !== 'conflict' && !options.missingEvidenceIds?.includes(instrument_id)
					)
					.map((candidate) => ({
						event_id: candidate.event_ids[0],
						instrument_id: candidate.instrument_id,
						strategy_id: 'breakout_20',
						strategy_version: strategy,
						engine_version: featureVersion,
						data_revision: dataRevision,
						event_date: session,
						observed_date: session,
						observed_at: cutoff,
						direction: 'bull',
						score: candidate.score,
						quality_flags: [],
						evidence_ids: []
					}))
			},
			instruments: completedIds.map((id) => instrument(id)),
			benchmark: instrument('jquants:TOPIX', 'index'),
			requestedInstrumentIds: [...eligibleIds],
			exclusions: [],
			historyParts: [],
			partitions: []
		}
	} satisfies Parameters<typeof batch.finish>[2];
	if (market === 'US' && options.scope === 'watchlist') {
		// Represent unsupported historic metadata without permitting the production writer to create it.
		await assert.rejects(
			batch.finish(run.runKey, lease.leaseToken, output),
			/Invalid private run-owned artifact key/
		);
		await db.batch([
			db
				.prepare(
					`UPDATE analysis_runs SET status = 'complete', published_at = ?2, finished_at = ?2,
				 lease_token = NULL, lease_expires_at = NULL, completed_count = eligible_count
				 WHERE run_key = ?1`
				)
				.bind(run.runKey, now.toISOString()),
			db
				.prepare(
					`INSERT INTO analysis_publications (source,scope,market,run_sequence)
				 SELECT source,scope,market,sequence FROM analysis_runs WHERE run_key = ?1`
				)
				.bind(run.runKey)
		]);
		return run.runKey;
	}
	const finished = await batch.finish(run.runKey, lease.leaseToken, output);
	assert.equal(finished?.status, options.partial ? 'partial' : 'complete');
	return run.runKey;
}

test('requires opt-in and verifies the complete private JP watchlist publication before charging', async () => {
	const published = await publish('a');
	assert.equal((await research.overview(null, 'en')).enabled, false);
	await assert.rejects(research.review(published, ids[0], 'en'), { code: 'research_disabled' });
	assert.equal((await research.overview(published, 'en')).usage.used, 0);
	await research.setEnabled(true);

	const invalid = [
		await publish('b', { source: 'fixture' }),
		await publish('c', { source: 'private' }),
		await publish('d', { source: 'private', scope: 'watchlist', market: 'US' }),
		await publish('e', { source: 'private', scope: 'watchlist', partial: true })
	];
	for (const runKey of invalid) {
		await assert.rejects(research.review(runKey, ids[0], 'en'), { code: 'research_publication' });
	}
	for (const id of [ids[5], ids[7], ids[8], 'jquants:9999']) {
		await assert.rejects(research.review(published, id, 'en'), { code: 'research_candidate' });
	}

	const snapshot = await db
		.prepare('SELECT snapshot_key FROM analysis_runs WHERE run_key = ?')
		.bind(published)
		.first<{ snapshot_key: string }>();
	assert.ok(snapshot);
	await bucket.delete(snapshot.snapshot_key);
	await assert.rejects(research.review(published, ids[0], 'en'), /snapshot is missing/i);
	await bucket.put(snapshot.snapshot_key, '{}');
	await assert.rejects(research.review(published, ids[0], 'en'), /snapshot checksum/i);
	assert.equal((await research.overview(null, 'en')).usage.used, 0);
});

test('rechecks opt-in in the transaction after reading the pinned R2 snapshot', async () => {
	await research.setEnabled(true);
	const published = await publish('3');
	const beforeReview = await research.overview(published, 'en');
	let reads = 0;
	const reviewing = new PrivateResearchWorkspace(
		db,
		{
			get: async (key) => {
				reads++;
				await research.setEnabled(false);
				return bucket.get(key);
			},
			put: bucket.put.bind(bucket)
		},
		{ now: () => now }
	);
	await assert.rejects(reviewing.review(published, ids[0], 'en'), { code: 'research_disabled' });
	assert.equal(reads, 1);
	const afterReview = await research.overview(published, 'en');
	assert.deepEqual(afterReview, { ...beforeReview, enabled: false });
});

test('deduplicates concurrent locale replays, caps new reviews, and preserves a review through corrections and day rollover', async () => {
	await research.setEnabled(true);
	const published = await publish('f');
	const [english, japanese] = await Promise.all([
		research.review(published, ids[0], 'en'),
		research.review(published, ids[0], 'ja')
	]);
	assert.equal(english.runKey, published);
	assert.equal(english.instrumentId, ids[0]);
	assert.equal(english.session, session);
	assert.match(english.inputHash, /^[a-f0-9]{64}$/);
	assert.equal(english.inputHash, japanese.inputHash);
	assert.equal(english.createdAt, japanese.createdAt);
	assert.notEqual(english.output.summary, japanese.output.summary);
	assert.equal(english.output.assessment, japanese.output.assessment);
	assert.deepEqual(english.output.evidence_ids, japanese.output.evidence_ids);
	assert.deepEqual(english.evidence, japanese.evidence);
	assert.ok(english.evidence.length > 0);
	assert.deepEqual((await research.overview(published, 'ja', ids[0])).report, japanese);
	assert.deepEqual((await research.overview(published, 'en')).reviewedInstrumentIds, [ids[0]]);
	assert.equal((await research.overview(null, 'en')).usage.used, 1);

	const another = await publish('0', { instrumentIds: ids.slice(5, 7) });
	const proposed = ids
		.slice(1, 7)
		.map((id, index) => ({ id, runKey: index < 4 ? published : another }));
	const results = await Promise.allSettled(
		proposed.map(({ id, runKey }) => research.review(runKey, id, 'en'))
	);
	assert.equal(results.filter((result) => result.status === 'fulfilled').length, 4);
	for (const result of results) {
		if (result.status === 'rejected') assert.equal(result.reason.code, 'research_quota');
	}
	assert.equal((await research.overview(null, 'en')).usage.used, 5);
	const charges = await db
		.prepare(
			'SELECT COUNT(*) AS reviews, SUM(token_count) AS tokens, SUM(cost_microusd) AS cost FROM private_research_reviews'
		)
		.first();
	assert.deepEqual(charges, { reviews: 5, tokens: 0, cost: 0 });
	assert.deepEqual(await research.review(published, ids[0], 'en'), english);
	assert.equal(
		await db.prepare('SELECT COUNT(*) FROM analysis_research').first<number>('COUNT(*)'),
		0
	);

	const corrected = await publish('1');
	await assert.rejects(research.review(corrected, ids[0], 'en'), { code: 'research_revision' });
	assert.equal((await research.overview(corrected, 'en', ids[0])).report, null);
	now = new Date('2026-12-08T00:00:00Z');
	assert.deepEqual((await research.overview(null, 'en')).usage, {
		day: '2026-12-08',
		used: 0,
		limit: 5
	});
	assert.deepEqual(await research.review(published, ids[0], 'en'), english);
	const fresh = proposed.find((_, index) => results[index].status === 'rejected');
	assert.ok(fresh);
	await research.review(fresh.runKey, fresh.id, 'en');
	assert.equal((await research.overview(null, 'en')).usage.used, 1);
});

test('enforces an owner monthly limit independently of the UTC daily reset', async () => {
	now = new Date('2027-01-30T23:59:59Z');
	await research.setEnabled(true, 1);
	const published = await publish('2', { strategyVersion: 'test-strategy/2' });
	assert.deepEqual((await research.overview(null, 'en')).monthlyUsage, {
		month: '2027-01',
		used: 0,
		limit: 1
	});
	const januaryReview = await research.review(published, ids[0], 'en');
	now = new Date('2027-01-31T00:00:00Z');
	assert.equal((await research.overview(null, 'en')).usage.used, 0);
	await assert.rejects(research.review(published, ids[1], 'en'), {
		code: 'research_monthly_quota'
	});
	assert.deepEqual(await research.review(published, ids[0], 'en'), januaryReview);
	assert.equal((await research.overview(null, 'en')).usage.used, 0);
	now = new Date('2027-02-01T00:00:00Z');
	await research.review(published, ids[1], 'en');
	assert.deepEqual((await research.overview(null, 'en')).monthlyUsage, {
		month: '2027-02',
		used: 1,
		limit: 1
	});
});

test('accepts the first review for a pinned ranking after a newer same-session publication', async () => {
	now = new Date('2027-03-01T00:00:00Z');
	await research.setEnabled(true, 50);
	const batch = new AnalysisBatchStore<ChunkedWatchlistPublication>(db, bucket, {
		source: 'private',
		scope: 'watchlist'
	});
	const options = { strategyVersion: 'test-strategy/3', instrumentIds: [ids[0]] };
	const original = await publish('4', options);
	const displayed = await batch.getPublished('JP', session);
	assert.equal(displayed?.run.runKey, original);
	assert.equal(displayed?.result.analysis.rankings[0].instrument_id, ids[0]);
	assert.equal((await research.overview(original, 'en', ids[0])).report, null);

	const corrected = await publish('5', { ...options, inputCutoffAt: '2026-12-04T08:00:00Z' });
	assert.equal((await batch.getPublished('JP', session))?.run.runKey, corrected);

	const report = await research.review(original, ids[0], 'en');
	assert.equal(report.runKey, original);
	assert.deepEqual((await research.overview(original, 'en', ids[0])).report, report);
	assert.deepEqual(await research.review(original, ids[0], 'en'), report);
	await assert.rejects(research.review(corrected, ids[0], 'en'), {
		code: 'research_revision'
	});
	assert.equal((await research.overview(corrected, 'en', ids[0])).report, null);
	assert.equal((await research.overview(null, 'en')).usage.used, 1);
});

test('attests prospective review availability with a fresh clock after saving the report', async () => {
	const createdAt = '2027-05-01T23:59:59.999Z';
	const availableAt = '2027-05-02T00:00:00.001Z';
	let tick = 0;
	const reviewing = new PrivateResearchWorkspace(db, bucket, {
		now: () => new Date(tick++ === 0 ? createdAt : availableAt)
	});
	await reviewing.setEnabled(true, 50);
	const published = await publish('7', { strategyVersion: 'test-strategy/availability' });
	const report = await reviewing.review(published, ids[0], 'en');
	assert.equal(report.createdAt, createdAt);
	assert.equal(report.availableAt, availableAt);
	const saved = await db
		.prepare(
			`SELECT research_day, availability_version, available_at, output_hash, output_en_json, output_ja_json
			FROM private_research_reviews WHERE run_key = ?`
		)
		.bind(published)
		.first<{
			research_day: string;
			availability_version: number;
			available_at: string;
			output_hash: string;
			output_en_json: string;
			output_ja_json: string;
		}>();
	assert.ok(saved);
	assert.equal(saved.research_day, '2027-05-01');
	assert.equal(saved.availability_version, 1);
	assert.equal(saved.available_at, availableAt);
	const bytes = new TextEncoder().encode(
		JSON.stringify([JSON.parse(saved.output_en_json), JSON.parse(saved.output_ja_json)])
	);
	const expectedHash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
	assert.equal(saved.output_hash, expectedHash);
	assert.equal((await reviewing.review(published, ids[0], 'ja')).availableAt, availableAt);
});

test('recovers an interrupted post-commit witness once without upgrading legacy rows', async () => {
	const createdAt = '2027-06-01T00:00:00.000Z';
	let clock = createdAt;
	const reviewing = new PrivateResearchWorkspace(db, bucket, { now: () => new Date(clock) });
	await reviewing.setEnabled(true, 50);
	const published = await publish('8', {
		strategyVersion: 'test-strategy/interrupted-availability'
	});
	await db
		.prepare(
			`CREATE TRIGGER interrupt_review_availability BEFORE UPDATE OF available_at ON private_research_reviews
			BEGIN SELECT RAISE(ABORT, 'injected availability failure'); END`
		)
		.run();
	try {
		await assert.rejects(reviewing.review(published, ids[0]), /injected availability failure/);
		const overview = await reviewing.overview(published, 'en', ids[0]);
		const saved = overview.report;
		assert.equal(saved?.createdAt, createdAt);
		assert.equal(saved.availableAt, null);
		assert.deepEqual(overview.pendingAvailabilityInstrumentIds, [ids[0]]);
		assert.equal((await reviewing.overview(null, 'en')).usage.used, 1);
	} finally {
		await db.prepare('DROP TRIGGER IF EXISTS interrupt_review_availability').run();
	}
	clock = '2027-06-01T00:00:02.000Z';
	const [english, japanese] = await Promise.all([
		reviewing.review(published, ids[0], 'en'),
		reviewing.review(published, ids[0], 'ja')
	]);
	assert.equal(english.availableAt, clock);
	assert.equal(japanese.availableAt, clock);
	assert.equal(english.createdAt, createdAt);
	assert.deepEqual(
		(await reviewing.overview(published, 'en')).pendingAvailabilityInstrumentIds,
		[]
	);
	assert.equal((await reviewing.overview(null, 'en')).usage.used, 1);
	clock = '2027-06-01T00:00:03.000Z';
	assert.equal((await reviewing.review(published, ids[0])).availableAt, english.availableAt);

	const legacy = await publish('9', { strategyVersion: 'test-strategy/legacy-availability' });
	const original = await reviewing.review(legacy, ids[0]);
	// Reinsert only the columns available before migration 040.
	const legacyFields = `run_key, instrument_id, market, session_date, strategy_version, input_hash,
		research_day, created_at, model_id, prompt_version, policy_status, input_json, output_en_json,
		output_ja_json, token_count, cost_microusd`;
	await db
		.prepare(
			`INSERT OR REPLACE INTO private_research_reviews (${legacyFields})
			SELECT ${legacyFields} FROM private_research_reviews
			WHERE run_key = ? AND instrument_id = ?`
		)
		.bind(legacy, ids[0])
		.run();
	clock = '2027-06-01T00:00:04.000Z';
	assert.deepEqual(await reviewing.review(legacy, ids[0]), { ...original, availableAt: null });
	const legacyOverview = await reviewing.overview(legacy, 'en', ids[0]);
	assert.equal(legacyOverview.report?.availableAt, null);
	assert.deepEqual(legacyOverview.pendingAvailabilityInstrumentIds, []);
	assert.equal((await reviewing.overview(null, 'en')).usage.used, 2);
});

test('protects the saved prospective review and its established availability from D1 updates', async () => {
	const reviewing = new PrivateResearchWorkspace(db, bucket, {
		now: () => new Date('2027-07-01T00:00:00.000Z')
	});
	await reviewing.setEnabled(true, 50);
	const published = await publish('a', { strategyVersion: 'test-strategy/immutable-review' });
	const saved = await reviewing.review(published, ids[0]);
	for (const assignment of [
		"output_en_json = '{}'",
		"input_json = '{}'",
		`input_hash = '${'a'.repeat(64)}'`,
		`output_hash = '${'b'.repeat(64)}'`,
		"research_day = '2027-07-02'",
		"created_at = '2027-06-30T00:00:00.000Z'",
		"session_date = '2026-12-03'",
		'availability_version = NULL, output_hash = NULL'
	]) {
		await assert.rejects(
			db
				.prepare(`UPDATE private_research_reviews SET ${assignment} WHERE run_key = ?`)
				.bind(published)
				.run(),
			/private_research_review_immutable/
		);
	}
	for (const value of ['2027-07-01T00:00:01.000Z', null]) {
		await assert.rejects(
			db
				.prepare('UPDATE private_research_reviews SET available_at = ? WHERE run_key = ?')
				.bind(value, published)
				.run(),
			/private_research_availability_immutable/
		);
	}
	assert.deepEqual((await reviewing.overview(published, 'en', ids[0])).report, saved);
});

test('skips a top ranked row without verified evidence before choosing five review candidates', async () => {
	now = new Date('2027-04-01T00:00:00Z');
	await research.setEnabled(true, 50);
	const published = await publish('6', {
		strategyVersion: 'test-strategy/skip',
		missingEvidenceIds: [ids[0]]
	});
	await assert.rejects(research.review(published, ids[0]), { code: 'research_candidate' });
	await assert.rejects(research.review(published, ids[6]), { code: 'research_candidate' });
	const reviewed = await research.review(published, ids[5]);
	assert.equal(reviewed.runKey, published);
	assert.equal(reviewed.instrumentId, ids[5]);
	assert.ok(reviewed.evidence.some(({ kind }) => kind === 'signal'));
	assert.equal((await research.overview(published, 'en')).usage.used, 1);
});

test('uses the compact shortlist and revalidates only the selected candidate evidence', async (t) => {
	now = new Date('2027-04-02T00:00:00Z');
	await research.setEnabled(true, 50);
	const runKey = await publish('7', { strategyVersion: 'test-strategy/compact' });
	const batch = new AnalysisBatchStore<ChunkedWatchlistPublication>(db, bucket, {
		source: 'private',
		scope: 'watchlist'
	});
	const pinned = await batch.getResult(runKey);
	assert.ok(pinned?.run.publishedAt);
	const { run, result } = pinned;
	const publishedAt = pinned.run.publishedAt;
	const expected = buildPrivateResearchInput(run, result, ids[2]);
	assert.ok(expected);
	const reads: string[] = [];
	let mismatched = true;
	t.mock.method(
		WatchlistPublicationReader.prototype,
		'open',
		async ({ runKey: requested }: { runKey?: string }) => {
			assert.equal(requested, runKey);
			return {
				run,
				publishedAt,
				stale: false,
				header: {
					market: 'JP',
					session,
					strategyVersion: run.strategyVersion,
					benchmark: result.benchmark,
					requested: ids.length,
					included: ids.length,
					excludedCount: 0,
					researchCandidateIds: ids.slice(0, 5)
				},
				async evidence(id: string) {
					reads.push(id);
					return {
						instrument: result.instruments.find((item) => item.id === id) ?? null,
						row: result.analysis.instruments.find((item) => item.instrument_id === id) ?? null,
						ranking: result.analysis.rankings.find((item) => item.instrument_id === id) ?? null,
						events: result.analysis.events
							.filter((item) => item.instrument_id === id)
							.map((item) => (mismatched ? { ...item, data_revision: 'incorrect-revision' } : item))
					};
				}
			};
		}
	);
	const compact = new PrivateResearchWorkspace(
		db,
		{
			get: async () => assert.fail('compact research cannot read the whole batch snapshot'),
			put: bucket.put.bind(bucket)
		},
		{ now: () => now }
	);
	await assert.rejects(compact.review(runKey, ids[5]), { code: 'research_candidate' });
	assert.deepEqual(reads, []);
	await assert.rejects(compact.review(runKey, ids[2]), { code: 'research_candidate' });
	assert.deepEqual(reads, [ids[2]]);
	assert.equal((await compact.overview(null, 'en')).usage.used, 0);
	mismatched = false;
	const report = await compact.review(runKey, ids[2], 'ja');
	assert.deepEqual(reads, [ids[2], ids[2]]);
	assert.deepEqual(report.evidence, expected.evidence);
	assert.deepEqual(report.output, mockPrivateResearch(expected, 'ja'));
});
