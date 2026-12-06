import assert from 'node:assert/strict';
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
import type { ChunkedWatchlistPublication } from '../../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';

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
		'026_private_watchlist_research.sql'
	]) {
		const migration = await readFile(
			new URL(`../../migrations/${filename}`, import.meta.url),
			'utf8'
		);
		await db.batch(
			migration
				.split(';')
				.filter((sql) => sql.trim())
				.map((sql) => db.prepare(sql))
		);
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
	const finished = await batch.finish(run.runKey, lease.leaseToken, {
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
					.filter(({ direction }) => direction !== 'conflict')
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
	});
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
