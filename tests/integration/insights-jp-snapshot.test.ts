import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { Bar, Instrument } from '@trendivis/contracts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { publishLatestJpInsights } from '../../apps/web/src/lib/server/insights/jp-auto-publish.ts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import {
	JpInsightsArchiveError,
	readJpInsightsSnapshot
} from '../../apps/web/src/lib/server/insights/jp-snapshot.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const session = '2026-11-30';
const priorSession = '2026-11-27';
const completedAt = '2026-11-30T08:00:00.000Z';
const instrument: Instrument = {
	id: 'jquants:12340',
	provider: 'jquants',
	symbol: '12340',
	name: 'Example Industries',
	localizedNames: { ja: '例示工業' },
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock',
	jquants: { prodCat: '011', marketCode: '0111', s33Code: '0050' }
};
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;

function quote(date: string, close: number, factor = 1, kind: 'none' | 'split' = 'none'): Bar {
	return {
		session: date,
		open: close,
		high: close,
		low: close,
		close,
		volume: 100,
		adjustedClose: null,
		adjustment: { factor, kind },
		availableAt: date === session ? completedAt : '2026-11-27T08:00:00.000Z',
		basis: 'raw',
		revision: `revision-${date}`
	};
}

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	for (const name of [
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'080_market_jquants_compact_master.sql',
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
});

after(async () => runtime.dispose());

test('reads only completed classified scan pages and keeps exact prior-session prices', async () => {
	const store = new MarketJQuantsPageStore(db, bucket, {
		now: () => Date.parse('2026-12-01T00:00:00Z')
	});
	for (const [id, date, close, factor, kind] of [
		['jp-prior', priorSession, 1600, 1, 'none'],
		['jp-current', session, 800, 0.5, 'split']
	] as const) {
		const leaseToken = `${id}-lease`;
		await db
			.prepare(
				`INSERT INTO market_daily_scans
				(id, mode, provider, exchange, session_date, status, available_at, lease_token)
				VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?)`
			)
			.bind(id, date, Date.parse('2026-12-02T00:00:00Z'), leaseToken)
			.run();
		const scope = { jobId: id, sessionDate: date };
		const observedAt = date === session ? completedAt : '2026-11-27T08:00:00.000Z';
		await store.savePage({
			...scope,
			phase: 'master',
			cursor: null,
			leaseToken,
			observedAt,
			nextCursor: null,
			items: [{ code: instrument.symbol, instrument }]
		});
		await store.savePage({
			...scope,
			phase: 'prices',
			cursor: null,
			leaseToken,
			observedAt,
			nextCursor: null,
			skipped: 0,
			items: [{ code: instrument.symbol, bar: quote(date, close, factor, kind) }]
		});
		await db
			.prepare(
				"UPDATE market_daily_scans SET status = 'complete', lease_token = NULL, available_at = ? WHERE id = ?"
			)
			.bind(Date.parse(date === session ? completedAt : '2026-11-27T08:00:00.000Z'), id)
			.run();
	}
	const snapshot = await readJpInsightsSnapshot(db, bucket as unknown as R2Bucket, session);
	assert.equal(snapshot.scope, 'full');
	assert.equal(snapshot.session, session);
	assert.equal(snapshot.companies.length, 1);
	assert.equal(snapshot.companies[0].close, 800);
	assert.equal(snapshot.companies[0].previousAdjustedClose, 800);
	assert.equal(snapshot.companies[0].chart.length, 2);
	assert.equal(snapshot.companies[0].revenue, null);
	assert.equal(snapshot.benchmark?.change, null);
	const enriched = await readJpInsightsSnapshot(db, bucket as unknown as R2Bucket, session, {
		historyCutoff: completedAt
	});
	assert.equal(enriched.companies[0].previousAdjustedClose, 800);
	assert.equal(enriched.companies[0].chart.length, 30);
	assert.deepEqual(enriched.companies[0].chart.slice(-2), [
		{ date: priorSession, close: 800 },
		{ date: session, close: 800 }
	]);
	assert.ok(enriched.companies[0].chart.slice(0, -2).every(({ close }) => close === null));
	const history = bucket as unknown as R2Bucket;
	assert.equal(await publishLatestJpInsights(db, history), true);
	assert.equal(
		(await new InsightsSnapshotStore(db, history).getLatestSummary('JP'))?.session,
		session
	);
	assert.equal(await publishLatestJpInsights(db, history), false);

	// The TOPIX import may commit just after the completed equity scan.
	const snapshots = new InsightsSnapshotStore(db, history);
	assert.equal((await snapshots.getLatestSummary('JP'))?.benchmark?.change, null);
	const topixObservedAt = '2026-11-30T08:00:14.000Z';
	const topix: Instrument = {
		id: 'jquants:TOPIX',
		provider: 'jquants',
		symbol: 'TOPIX',
		name: 'TOPIX',
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: 'index'
	};
	await new MarketImportStore(db, history).save({
		instrument: topix,
		from: priorSession,
		to: session,
		requests: 1,
		observedAt: topixObservedAt,
		bars: [
			{ ...quote(priorSession, 2500), availableAt: topixObservedAt },
			{ ...quote(session, 2525), availableAt: topixObservedAt }
		]
	});
	assert.equal(await publishLatestJpInsights(db, history), true);
	const updated = await snapshots.getLatestSummary('JP');
	assert.equal(updated?.session, session);
	assert.equal(updated?.cutoff, topixObservedAt);
	assert.ok(Math.abs((updated?.benchmark?.change ?? 0) - 0.01) < 1e-10);
	assert.equal(await publishLatestJpInsights(db, history), false);
});

test('rejects a completed legacy scan without classification evidence', async () => {
	const legacySession = '2026-12-01';
	const id = 'jp-legacy';
	const leaseToken = 'legacy-lease';
	await db
		.prepare(
			`INSERT INTO market_daily_scans
			(id, mode, provider, exchange, session_date, status, available_at, lease_token)
			VALUES (?, 'live', 'jquants', 'JP', ?, 'active', ?, ?)`
		)
		.bind(id, legacySession, Date.parse('2026-12-03T00:00:00Z'), leaseToken)
		.run();
	const store = new MarketJQuantsPageStore(db, bucket, {
		now: () => Date.parse('2026-12-02T00:00:00Z')
	});
	const scope = { jobId: id, sessionDate: legacySession };
	const stale = { ...instrument, jquants: undefined };
	await store.savePage({
		...scope,
		phase: 'master',
		cursor: null,
		leaseToken,
		observedAt: '2026-12-01T08:00:00.000Z',
		nextCursor: null,
		items: [{ code: stale.symbol, instrument: stale }]
	});
	await store.savePage({
		...scope,
		phase: 'prices',
		cursor: null,
		leaseToken,
		observedAt: '2026-12-01T08:00:00.000Z',
		nextCursor: null,
		skipped: 0,
		items: [
			{
				code: stale.symbol,
				bar: {
					...quote(legacySession, 800),
					availableAt: '2026-12-01T08:00:00.000Z'
				}
			}
		]
	});
	await db
		.prepare(
			"UPDATE market_daily_scans SET status = 'complete', lease_token = NULL, available_at = ? WHERE id = ?"
		)
		.bind(Date.parse('2026-12-01T08:01:00.000Z'), id)
		.run();
	await assert.rejects(
		readJpInsightsSnapshot(db, bucket as unknown as R2Bucket, legacySession),
		JpInsightsArchiveError
	);
});
