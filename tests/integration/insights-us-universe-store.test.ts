import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { UsEtfBackfillStore } from '../../apps/web/src/lib/server/insights/us-etf-backfill-store.ts';
import { Miniflare } from 'miniflare';
import {
	UsUniverseStore,
	type UsUniverseListing
} from '../../apps/web/src/lib/server/insights/us-universe-store.ts';
import { publishCompletedUsUniverse } from '../../apps/web/src/lib/server/insights/us-universe-publish.ts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { deriveUs52WeekData } from '../../apps/web/src/lib/server/insights/us-52-week.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let store: UsUniverseStore;
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'010_market_import.sql',
		'014_market_daily_scans.sql',
		'015_market_history_archives.sql',
		'016_market_jquants_pages.sql',
		'018_market_jquants_symbol_index.sql',
		'019_market_combined_history.sql',
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql',
		'065_insights_us_universe.sql',
		'088_us_universe_claim_queue.sql',
		'067_insights_us_history_index.sql',
		'077_insights_us_etfs.sql',
		'078_us_etf_backfill.sql',
		'079_insights_us_universe_recent_batches.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.map((part) => part.trim())
				.filter(Boolean)
				.map((part) => db.prepare(part))
		);
	}
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	store = new UsUniverseStore(db, history);
});

test('publishes only the complete universe and retains confirmed rows with no price', async () => {
	const session = '2026-12-10';
	const cutoff = '2026-12-10T22:00:00.000Z';
	const observed = Date.parse(cutoff);
	await store.ensureJob(
		session,
		[
			{ symbol: 'AAAA', name: 'One', venue: 'NYSE', identity: 'one', securityId: 'one' },
			{ symbol: 'BBBB', name: 'Two', venue: 'Nasdaq', identity: 'two', securityId: 'two' },
			{
				symbol: 'ZZZZ',
				name: 'Example ETF',
				venue: 'NYSE',
				asset: 'etf',
				etfVenue: 'NYSE Arca',
				identity: 'etf-one',
				securityId: 'etf-one'
			}
		],
		cutoff,
		observed
	);
	const raw = new TextEncoder().encode('{}');
	assert.equal((await store.claimNext(session, 'a', observed))?.symbol, 'AAAA');
	assert.equal(
		await store.completeSymbol(
			session,
			'a',
			'AAAA',
			{
				recentRows: { bars: [{ date: session, close: 125, volume: 1000 }], splits: [] },
				rawBytes: raw,
				hasData: true
			},
			observed
		),
		true
	);
	assert.equal(await publishCompletedUsUniverse(db, history, session), false);
	assert.equal((await store.claimNext(session, 'b', observed))?.symbol, 'BBBB');
	assert.equal(
		await store.completeSymbol(
			session,
			'b',
			'BBBB',
			{
				recentRows: { bars: [], splits: [] },
				rawBytes: raw,
				hasData: false
			},
			observed
		),
		true
	);
	assert.equal((await store.claimNext(session, 'c', observed))?.symbol, 'ZZZZ');
	assert.equal(
		await store.completeSymbol(
			session,
			'c',
			'ZZZZ',
			{
				recentRows: { bars: [{ date: session, close: 50, volume: 2000 }], splits: [] },
				rawBytes: raw,
				hasData: true
			},
			observed
		),
		true
	);
	assert.equal(await publishCompletedUsUniverse(db, history, session), true);
	const snapshot = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.equal(snapshot?.scope, 'full');
	assert.deepEqual(
		snapshot?.companies.map(({ code, close }) => [code, close]),
		[
			['AAAA', 125],
			['BBBB', null]
		]
	);
	assert.equal((await store.getLatestEtfByIdOrSymbol('us:etf-one'))?.row.symbol, 'ZZZZ');
	assert.equal((await store.getLatestEtfByIdOrSymbol('zzzz'))?.cutoff, cutoff);
	assert.deepEqual(
		(await store.listRecentRows(session, null, 10, 'stock')).map(({ symbol }) => symbol),
		['AAAA', 'BBBB']
	);
	assert.deepEqual(
		(await store.listRecentRows(session, null, 10, 'etf')).map(({ symbol }) => symbol),
		['ZZZZ']
	);
	assert.deepEqual(
		(await store.listRecentRows(session, null, 10)).map(({ symbol }) => symbol),
		['AAAA', 'BBBB', 'ZZZZ']
	);
	const compactRow = await db
		.prepare(
			'SELECT recent_json AS recentJson FROM insights_us_universe_symbols WHERE session_date=? AND symbol=?'
		)
		.bind(session, 'ZZZZ')
		.first<{ recentJson: string | null }>();
	assert.equal(compactRow?.recentJson, null);
	assert.deepEqual(await store.listLatestEtfs({ query: 'example', limit: 10 }), [
		{
			symbol: 'ZZZZ',
			name: 'Example ETF',
			etfVenue: 'NYSE Arca',
			securityId: 'etf-one',
			session,
			cutoff
		}
	]);
	assert.equal(await publishCompletedUsUniverse(db, history, session), false);
	assert.equal(snapshot?.benchmark?.change, null);
	const indexObservation = '2026-12-11T11:00:00.000Z';
	const previousSession = '2026-12-09';
	await new MarketImportStore(db, history).save({
		instrument: {
			id: 'eodhd:INDX:GSPC',
			provider: 'eodhd',
			symbol: 'GSPC.INDX',
			name: 'S&P 500',
			market: 'US',
			mic: 'INDX',
			currency: 'USD',
			timezone: 'America/New_York',
			asset: 'index'
		},
		from: previousSession,
		to: session,
		observedAt: indexObservation,
		requests: 2,
		bars: [previousSession, session].map((date, index) => ({
			session: date,
			open: 5000,
			high: 5100,
			low: 4900,
			close: index ? 5050 : 5000,
			volume: 0,
			basis: 'raw',
			adjustedClose: null,
			availableAt: indexObservation,
			revision: `late-${index}`
		}))
	});
	assert.equal(await publishCompletedUsUniverse(db, history, session), true);
	const snapshots = new InsightsSnapshotStore(db, history);
	const refreshed = await snapshots.getLatest('US');
	assert.notEqual(refreshed?.id, snapshot?.id);
	assert.equal(refreshed?.session, session);
	assert.equal(refreshed?.cutoff, indexObservation);
	assert.ok(Math.abs((refreshed?.benchmark?.change ?? 0) - 0.01) < 1e-12);
	assert.equal(refreshed?.companies.find(({ code }) => code === 'AAAA')?.close, 125);
	assert.equal((await snapshots.get('US', snapshot!.id))?.benchmark?.change, null);
	assert.equal(await publishCompletedUsUniverse(db, history, session), false);
});
after(async () => runtime.dispose());

test('shows historical ETF seeds from the ETF catalog without adding them to a frozen stock roster', async () => {
	const seeds = new UsEtfBackfillStore(db, history);
	const session = '2026-12-09';
	const from = '2025-12-09';
	const cutoff = '2026-12-09T22:00:00Z';
	const listing = {
		symbol: 'EXETF',
		name: 'Example historical ETF',
		asset: 'etf',
		venue: 'NYSE',
		etfVenue: 'NYSE Arca',
		identity: 'EXETF.ARCA',
		securityId: 'EXETF.ARCA'
	} satisfies UsUniverseListing;
	await seeds.ensureJob(session, [listing], cutoff);
	const token = 'fixture-seed';
	assert.equal((await seeds.claimNext(session, token))?.securityId, listing.securityId);
	const bars = [
		{ session: from, close: 59, volume: 500 },
		{ session, close: 65, volume: 600 }
	];
	const splits = [{ session, priceFactor: 0.5 }];
	await seeds.completeSymbol(session, token, listing.securityId, {
		recentRows: { bars: [{ date: session, close: 65, volume: 600 }], splits },
		rawBytes: new TextEncoder().encode(
			JSON.stringify({ symbol: listing.symbol, from, to: session, bars, splits })
		),
		hasData: true
	});
	assert.equal((await seeds.getJob(session))?.status, 'complete');
	assert.equal(
		(await store.getLatestEtfByIdOrSymbol(listing.symbol))?.row.securityId,
		listing.securityId
	);
	assert.equal(
		(await store.listLatestEtfs({ query: listing.symbol }))[0]?.securityId,
		listing.securityId
	);
	assert.equal(
		(await store.listLatestEtfs({ query: 'historical ETF' }))[0]?.securityId,
		listing.securityId
	);
	assert.deepEqual((await store.readHistoricalBars(listing.securityId, from, session)).bars, bars);
	assert.deepEqual(
		(await store.readEtfSeed(listing.securityId, '2026-12-10', true))?.splits,
		splits
	);
	assert.equal(await store.getJob(session), null);
});

test('freezes a large roster atomically and rejects a different roster', async () => {
	const roster: UsUniverseListing[] = Array.from({ length: 1001 }, (_, index) => {
		const symbol = `T${String(index).padStart(4, '0')}`;
		return {
			symbol,
			name: `Company ${index}`,
			venue: index % 2 ? 'NYSE' : 'Nasdaq',
			identity: `id-${index}`,
			securityId: `sec-${index}`
		};
	});
	const job = await store.ensureJob('2026-12-11', roster, '2026-12-11T22:00:00.000Z', 1);
	assert.equal(job?.expectedCount, roster.length);
	assert.equal((await store.getRoster('2026-12-11')).length, roster.length);
	await assert.rejects(
		() => store.ensureJob('2026-12-11', roster.slice(1), '2026-12-11T22:00:00.000Z', 2),
		/roster changed/
	);
});

test('commits a bounded US completion batch only when every claim is still valid', async () => {
	const session = '2026-12-12';
	const roster: UsUniverseListing[] = ['BATCHA', 'BATCHB'].map((symbol) => ({
		symbol,
		name: symbol,
		venue: 'NYSE',
		identity: symbol,
		securityId: symbol
	}));
	await store.ensureJob(session, roster, `${session}T22:00:00.000Z`);
	const claims = [
		await store.claimNext(session, 'batch-worker'),
		await store.claimNext(session, 'batch-worker')
	];
	assert.ok(claims[0]);
	assert.ok(claims[1]);
	const makeItem = (index: number, token: string) => ({
		listing: roster[index]!,
		token,
		recentRows: { bars: [{ date: session, close: 100 + index, volume: 10 }], splits: [] },
		rawBytes: new TextEncoder().encode('{}'),
		hasData: true
	});
	assert.equal(
		await store.completeBatch(session, [makeItem(0, 'batch-worker'), makeItem(1, 'stale-token')]),
		false
	);
	assert.equal((await store.getJob(session))?.completeCount, 0);
	const [firstCompletion, concurrentCompletion] = await Promise.all([
		store.completeBatch(session, [makeItem(0, 'batch-worker'), makeItem(1, 'batch-worker')]),
		store.completeBatch(session, [makeItem(0, 'batch-worker'), makeItem(1, 'batch-worker')])
	]);
	assert.equal([firstCompletion, concurrentCompletion].filter(Boolean).length, 1);
	assert.equal(
		await store.completeBatch(session, [makeItem(0, 'batch-worker'), makeItem(1, 'batch-worker')]),
		false
	);
	assert.equal((await store.getJob(session))?.completeCount, 2);
	assert.deepEqual(
		(await store.listRecentRows(session)).map(({ bars }) => bars[0]?.close),
		[100, 101]
	);
});

test('claim ordering considers eligible queued and expired leases, excluding retry delays and live leases', async () => {
	const session = '2026-12-13';
	const roster: UsUniverseListing[] = ['AAA', 'BBB', 'CCC', 'DDD'].map((symbol) => ({
		symbol,
		name: symbol,
		venue: 'NYSE',
		identity: symbol,
		securityId: symbol
	}));
	await store.ensureJob(session, roster, `${session}T22:00:00.000Z`);
	const now = Date.parse(`${session}T23:00:00.000Z`);
	const a = await store.claimNext(session, 'old-a', now - 5_000, 1_000);
	const b = await store.claimNext(session, 'old-b', now - 4_000, 1_000);
	assert.deepEqual([a?.symbol, b?.symbol], ['AAA', 'BBB']);
	await db
		.prepare(
			"UPDATE insights_us_universe_symbols SET attempts=0, status='queued', claim_token=NULL, lease_until=NULL WHERE session_date=? AND symbol='CCC'"
		)
		.bind(session)
		.run();
	await db
		.prepare(
			"UPDATE insights_us_universe_symbols SET retry_after=?, attempts=0 WHERE session_date=? AND symbol='CCC'"
		)
		.bind(now + 10_000, session)
		.run();
	await db
		.prepare(
			"UPDATE insights_us_universe_symbols SET status='active', lease_until=?, attempts=0 WHERE session_date=? AND symbol='DDD'"
		)
		.bind(now, session)
		.run();
	assert.equal((await store.claimNext(session, 'worker', now))?.symbol, 'AAA');
	assert.equal((await store.claimNext(session, 'worker2', now))?.symbol, 'BBB');
	assert.equal(await store.claimNext(session, 'worker3', now), null);
	assert.equal((await store.claimNext(session, 'worker4', now + 10_001))?.symbol, 'CCC');
});

test('claim permits queued retries at the due time and requires strictly expired leases', async () => {
	const session = '2026-12-14';
	const roster: UsUniverseListing[] = ['LEASED', 'RETRY'].map((symbol) => ({
		symbol,
		name: symbol,
		venue: 'NYSE',
		identity: symbol,
		securityId: symbol
	}));
	await store.ensureJob(session, roster, `${session}T22:00:00.000Z`);
	const now = Date.parse(`${session}T23:00:00.000Z`);
	await db
		.prepare(
			"UPDATE insights_us_universe_symbols SET status='active', claim_token='lease', lease_until=? WHERE session_date=? AND symbol='LEASED'"
		)
		.bind(now, session)
		.run();
	await db
		.prepare(
			"UPDATE insights_us_universe_symbols SET retry_after=? WHERE session_date=? AND symbol='RETRY'"
		)
		.bind(now, session)
		.run();
	assert.equal((await store.claimNext(session, 'worker', now))?.symbol, 'RETRY');
	assert.equal((await store.claimNext(session, 'worker2', now))?.symbol, undefined);
	assert.equal((await store.claimNext(session, 'worker3', now + 1))?.symbol, 'LEASED');
});

test('only the lease owner can fail a claim and explicit retry restores the job once', async () => {
	const session = '2027-02-03';
	const listing: UsUniverseListing = {
		symbol: 'ONE',
		name: 'One',
		venue: 'NYSE',
		identity: 'one',
		securityId: 'one'
	};
	await store.ensureJob(session, [listing], session + 'T22:00:00Z', 1);
	await store.claimNext(session, 'old', 2, 10);
	assert.equal((await store.claimNext(session, 'new', 13))?.attempts, 2);
	await store.failSymbol(session, 'old', 'ONE', 'stale', false, 14);
	assert.equal((await store.getJob(session))?.activeCount, 1);
	await store.failSymbol(session, 'new', 'ONE', 'provider', false, 15);
	const failed = await store.getJob(session);
	assert.equal(failed?.status, 'failed');
	assert.equal(failed?.failedCount, 1);
	assert.equal(failed?.completeCount, 0);
	await store.retryFailed(session, 16);
	await store.retryFailed(session, 17);
	const retry = await store.getJob(session);
	assert.equal(retry?.status, 'running');
	assert.equal(retry?.queuedCount, 1);
	assert.equal((await store.claimNext(session, 'final', 18))?.attempts, 1);
	assert.equal(
		await store.completeSymbol(
			session,
			'final',
			'ONE',
			{
				recentRows: { bars: [], splits: [] },
				rawBytes: new TextEncoder().encode('{}'),
				hasData: false
			},
			19
		),
		true
	);
	await store.failSymbol(session, 'new', 'ONE', 'stale', false, 20);
	const complete = await store.getJob(session);
	assert.equal(complete?.status, 'complete');
	assert.equal(complete?.completedAt, 19);
	assert.equal(complete?.completeCount, 1);
});

test('reads a decade from immutable dated captures and includes a later initial capture', async () => {
	const sessions = [
		'2017-01-03',
		'2018-01-03',
		'2019-01-03',
		'2020-01-06',
		'2021-01-04',
		'2022-01-04',
		'2023-01-04',
		'2024-01-04',
		'2025-01-06',
		'2026-01-05',
		'2027-01-04'
	];
	for (const session of sessions) {
		const securityId = 'decade-security';
		await store.ensureJob(
			session,
			[
				{
					symbol: 'DECADE',
					name: 'Decade Company',
					venue: 'NYSE',
					identity: securityId,
					securityId
				}
			],
			`${session}T22:00:00.000Z`,
			Date.parse(`${session}T22:00:00.000Z`)
		);
		const token = `decade-${session}`;
		assert.equal((await store.claimNext(session, token))?.symbol, 'DECADE');
		const previousYear = `${Number(session.slice(0, 4)) - 1}${session.slice(4)}`;
		const rawBars = [
			{ session: previousYear, close: Number(session.slice(0, 4)) - 1, volume: 100 },
			{
				session,
				close: Number(session.slice(0, 4)),
				volume: 100,
				open: Number(session.slice(0, 4)) - 1,
				high: Number(session.slice(0, 4)) + 1,
				low: Number(session.slice(0, 4)) - 2
			}
		];
		assert.equal(
			await store.completeSymbol(session, token, 'DECADE', {
				recentRows: { bars: [], splits: [] },
				rawBytes: new TextEncoder().encode(
					JSON.stringify({
						symbol: 'DECADE',
						from: previousYear,
						to: session,
						bars: rawBars,
						splits: []
					})
				),
				hasData: true
			}),
			true
		);
	}
	const history = await store.readHistoricalBars('decade-security', '2017-01-03', '2027-01-04');
	assert.equal(history.bars[0]?.session, '2017-01-03');
	assert.equal(history.bars.at(-1)?.session, '2027-01-04');
	assert.equal(history.bars.find(({ session }) => session === '2017-01-03')?.close, 2017);
	assert.equal(history.bars.find(({ session }) => session === '2027-01-04')?.close, 2027);
	assert.equal(history.bars.find(({ session }) => session === '2027-01-04')?.open, 2026);

	const futureSecurityId = 'initial-year-security';
	const initialSession = '2021-01-05';
	await store.ensureJob(
		initialSession,
		[
			{
				symbol: 'INITIAL',
				name: 'Initial Company',
				venue: 'Nasdaq',
				identity: futureSecurityId,
				securityId: futureSecurityId
			}
		],
		`${initialSession}T22:00:00.000Z`,
		Date.parse(`${initialSession}T22:00:00.000Z`)
	);
	const initialToken = `initial-${initialSession}`;
	assert.equal((await store.claimNext(initialSession, initialToken))?.symbol, 'INITIAL');
	const initialBars = [
		{ session: '2020-06-01', close: 42, volume: 420 },
		{ session: initialSession, close: 43, volume: 430 }
	];
	await store.completeSymbol(initialSession, initialToken, 'INITIAL', {
		recentRows: { bars: [], splits: [] },
		rawBytes: new TextEncoder().encode(
			JSON.stringify({
				symbol: 'INITIAL',
				from: '2020-01-04',
				to: initialSession,
				bars: initialBars,
				splits: []
			})
		),
		hasData: true
	});
	const initialYear = await store.readHistoricalBars(futureSecurityId, '2020-03-01', '2020-12-31');
	assert.deepEqual(
		initialYear.bars.map(({ session, close }) => [session, close]),
		[['2020-06-01', 42]]
	);
});

test('streams verified US raw captures and publishes the daily 52-week high', async () => {
	const session = '2026-12-11';
	const from = '2025-12-13';
	const observed = Date.parse(`${session}T22:00:00.000Z`);
	const listing = {
		symbol: 'HIGH',
		name: 'High Example Inc.',
		venue: 'NYSE' as const,
		identity: 'HIGH.NYSE',
		securityId: 'high-security'
	};
	await db
		.prepare('DELETE FROM insights_us_universe_jobs WHERE session_date=?')
		.bind(session)
		.run();
	await store.ensureJob(session, [listing], new Date(observed).toISOString(), observed);
	const token = 'high-capture';
	assert.equal((await store.claimNext(session, token, observed))?.symbol, listing.symbol);
	const capture = {
		symbol: listing.symbol,
		from,
		to: session,
		bars: [
			{ session: from, close: 80, volume: 1_000 },
			{ session, close: 100, volume: 1_200 }
		],
		splits: []
	};
	const computed = deriveUs52WeekData({
		session,
		capture,
		tradingSessions: [from, session]
	});
	assert.equal(computed.high52Week, 100);
	assert.equal(computed.latestClose, 100);
	assert.equal(computed.recentVolumes.length, 2);
	await store.completeSymbol(
		session,
		token,
		listing.symbol,
		{
			recentRows: {
				bars: [{ date: session, close: 100, volume: 1_200 }],
				splits: [],
				high52Week: computed.high52Week
			},
			rawBytes: new TextEncoder().encode(JSON.stringify(capture)),
			hasData: true
		},
		observed
	);
	const batches = [];
	for await (const batch of store.iterateRawCaptureBatches(session, 1, 1)) batches.push(batch);
	assert.equal(batches.length, 1);
	assert.equal(batches[0]?.get(listing.securityId)?.bars.length, 2);
	assert.equal(await publishCompletedUsUniverse(db, history, session), true);
	const snapshot = await new InsightsSnapshotStore(db, history).getLatest('US');
	assert.equal(snapshot?.companies.find(({ code }) => code === listing.symbol)?.high52Week, 100);
});
