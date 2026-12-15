import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { InsightsCompany, InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});

let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;
let store: InsightsSnapshotStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const migration of [
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.map((statement) => statement.trim())
				.filter(Boolean)
				.map((statement) => db.prepare(statement))
		);
	}
	store = new InsightsSnapshotStore(db, history);
});

beforeEach(async () => {
	await db.prepare('DELETE FROM insights_latest_snapshots').run();
	await db.prepare('DELETE FROM insights_snapshots').run();
	const page = await history.list({ prefix: 'private/insights/', limit: 1000 });
	if (page.objects.length) await history.delete(page.objects.map(({ key }) => key));
});

after(async () => runtime.dispose());

function company(id: string, market: InsightsMarket, name = 'Test Company'): InsightsCompany {
	return {
		id,
		issuerId: `${market}-${id}`,
		code: market === 'JP' ? '0123' : 'ABCD',
		name,
		venue: market === 'JP' ? 'Prime' : 'NYSE',
		sector: market === 'JP' ? '3600' : '3569',
		sectorName: market === 'JP' ? '機械' : 'Machinery',
		close: 120,
		previousAdjustedClose: 118,
		dividendPerShare: 3.6,
		revenue: 1_080_000,
		previousRevenue: 1_000_000,
		operatingProfit: 108_000,
		previousOperatingProfit: 100_000,
		equityRatio: 0.52,
		peerEquity: { count: 12, median: 0.45 },
		per: 12,
		peerPer: { count: 12, median: 16 },
		average25: 117,
		priorAverage25: 115,
		chart: [{ date: market === 'US' ? '2026-12-10' : '2026-12-11', close: 120 }]
	};
}

function snapshot({
	market = 'JP',
	id = 'jp-2026-12-11-r1',
	session = '2026-12-11',
	cutoff = market === 'JP' ? '2026-12-11T16:20:00Z' : '2026-12-11T21:50:00Z',
	companies = [company(`${market.toLowerCase()}-one`, market)],
	scope = 'full' as const
}: {
	market?: InsightsMarket;
	id?: string;
	session?: string;
	cutoff?: string;
	companies?: InsightsCompany[];
	scope?: 'full' | 'imported';
} = {}): InsightsSnapshot {
	return {
		market,
		id,
		session,
		timeZone: market === 'JP' ? 'Asia/Tokyo' : 'America/New_York',
		cutoff,
		scope,
		companies: companies.map((entry) => ({
			...entry,
			chart: entry.chart.map((point) => ({
				...point,
				date: point.date > session ? session : point.date
			}))
		})),
		fx: market === 'US' ? { rate: 150, date: session, revisionId: `${id}-fx` } : null,
		benchmark: { name: market === 'JP' ? 'TOPIX' : 'S&P 500', change: 0.01 }
	};
}

function interceptPuts(onPut: (key: string) => Promise<void>) {
	return new Proxy(history, {
		get(target, property) {
			if (property === 'put') {
				return async (...args: Parameters<R2Bucket['put']>) => {
					await onPut(args[0]);
					return target.put(...args);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	}) as unknown as R2Bucket;
}

test('stores immutable historical versions and keeps JP and US latest pointers independent', async () => {
	const jpOld = snapshot({ id: 'jp-old', session: '2026-12-10', cutoff: '2026-12-10T16:20:00Z' });
	const jpNew = snapshot({ id: 'jp-new' });
	const us = snapshot({ market: 'US', id: 'us-current' });
	assert.equal((await store.publish(jpOld)).isLatest, true);
	assert.equal((await store.publish(us)).isLatest, true);
	assert.equal((await store.publish(jpNew)).latestSnapshotId, jpNew.id);
	assert.equal((await store.getLatest('JP'))?.id, jpNew.id);
	assert.equal((await store.getLatest('US'))?.id, us.id);
	assert.deepEqual(await store.get('JP', jpOld.id), {
		...jpOld,
		cutoff: new Date(jpOld.cutoff).toISOString()
	});
	const summary = await store.getLatestSummary('US');
	assert.equal(summary?.snapshotId, us.id);
	assert.deepEqual(summary?.fx, us.fx);
	assert.equal(summary?.scope, 'full');
	const duplicate = await store.publish(jpNew);
	assert.equal(duplicate.isLatest, true);
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM insights_snapshots').first<number>('count'),
		3
	);
	await assert.rejects(
		store.publish({ ...jpNew, companies: [{ ...jpNew.companies[0]!, close: 121 }] }),
		{ code: 'snapshot_id_conflict', status: 409 }
	);
});

test('fills missing catalog metrics without changing the archived snapshot or newer values', async () => {
	const source = snapshot({
		companies: [{ ...company('jp-one', 'JP'), volatility20: 0.12, high52Week: null }]
	});
	await store.publish(source);
	assert.equal(await store.hasScreenMetricRevision('JP', source.id), false);
	assert.equal(
		await store.writeScreenMetricRevision(
			'JP',
			source.id,
			{ 'jp-one': { high52Week: 125, volatility20: 0.3, averageVolume5: -1, trendChanged: 'up' } },
			'revision-1'
		),
		true
	);
	assert.equal(await store.hasScreenMetricRevision('JP', source.id), true);
	assert.equal(await store.hasScreenMetricRevision('JP', source.id, 'revision-1'), true);
	assert.equal(await store.hasScreenMetricRevision('JP', source.id, 'revision-2'), false);
	const projected = (await store.getLatestCatalog('JP'))?.companies[0];
	assert.equal(projected?.high52Week, 125);
	assert.equal(projected.volatility20, 0.12);
	assert.equal(projected.averageVolume5, undefined);
	assert.equal(projected.trendChanged, 'up');
	assert.equal((await store.get('JP', source.id))?.companies[0]?.high52Week, null);
	assert.deepEqual(
		(await store.get('JP', source.id))?.companies[0]?.chart,
		source.companies[0]?.chart
	);
});

test('keeps the full universe primary and loads company charts separately from its catalog', async () => {
	const full = snapshot({
		market: 'US',
		id: 'us-full',
		session: '2026-12-10',
		cutoff: '2026-12-10T21:50:00Z'
	});
	const subset = snapshot({ market: 'US', id: 'us-subset', scope: 'imported' });
	await store.publish(subset);
	assert.equal((await store.publish(full)).isLatest, true);
	assert.equal((await store.publish({ ...subset, id: 'us-subset-later' })).isLatest, false);
	const catalog = await store.getLatestCatalog('US');
	assert.equal(catalog?.id, full.id);
	assert.deepEqual(catalog?.companies[0]?.chart, []);
	const companyId = full.companies[0]!.id;
	assert.deepEqual(
		(await store.getCompany('US', full.id, 0, companyId))?.chart,
		full.companies[0]!.chart
	);
	assert.equal((await store.get('US', subset.id))?.scope, 'imported');
});

test('an older concurrent snapshot completes without replacing the newer source cutoff', async () => {
	let announceStarted!: () => void;
	let releaseUpload!: () => void;
	const started = new Promise<void>((resolve) => (announceStarted = resolve));
	const gate = new Promise<void>((resolve) => (releaseUpload = resolve));
	const blockedHistory = interceptPuts(async (key) => {
		if (key.includes('/same-session-old/')) {
			announceStarted();
			await gate;
		}
	});
	const older = snapshot({ id: 'same-session-old' });
	const newer = snapshot({ id: 'same-session-new', companies: [company('jp-revised', 'JP')] });
	const olderPublish = new InsightsSnapshotStore(db, blockedHistory).publish(older);
	await started;
	await store.publish(newer);
	releaseUpload();
	await olderPublish;
	assert.equal((await store.getLatest('JP'))?.id, newer.id);
	assert.equal((await store.get('JP', older.id))?.companies[0]?.id, older.companies[0]?.id);
});

test('failed R2 staging leaves the previous complete version active and cleanup removes the orphan', async () => {
	const stable = snapshot({ id: 'jp-stable' });
	await store.publish(stable);
	let writes = 0;
	const failingHistory = interceptPuts(async () => {
		writes++;
		if (writes === 2) throw new Error('Simulated R2 write failure');
	});
	const largeCompanies = [
		company('jp-large-a', 'JP', 'あ'.repeat(300_000)),
		company('jp-large-b', 'JP', 'い'.repeat(300_000))
	];
	const failed = snapshot({ id: 'jp-failed-build', companies: largeCompanies });
	await assert.rejects(
		new InsightsSnapshotStore(db, failingHistory).publish(failed),
		/Simulated R2 write failure/
	);
	assert.equal(writes, 2);
	assert.equal((await store.getLatest('JP'))?.id, stable.id);
	assert.equal(await store.get('JP', failed.id), null);
	const orphanObjects = await history.list({ prefix: `private/insights/JP/${failed.id}/` });
	assert.equal(orphanObjects.objects.length, 1);
	await store.cleanupAbandoned(Date.now() + 10_000);
	assert.equal(
		(await history.list({ prefix: `private/insights/JP/${failed.id}/` })).objects.length,
		0
	);
	assert.equal((await store.getLatest('JP'))?.id, stable.id);
});

test('validates session, timezone and source cutoff before reserving a snapshot', async () => {
	const valid = snapshot();
	await assert.rejects(store.publish({ ...valid, timeZone: 'America/New_York' }), {
		code: 'snapshot_market_mismatch'
	});
	await assert.rejects(
		store.publish({ ...valid, session: '2026-12-12', cutoff: '2026-12-12T16:20:00Z' }),
		{ code: 'snapshot_session_invalid' }
	);
	await assert.rejects(store.publish({ ...valid, cutoff: '2026-02-31T16:20:00Z' }), {
		code: 'snapshot_cutoff_invalid'
	});
	await assert.rejects(store.publish({ ...valid, cutoff: '2027-12-11T16:20:00Z' }), {
		code: 'snapshot_cutoff_future'
	});
	await assert.rejects(store.publish({ ...valid, cutoff: '2026-12-11T06:29:00Z' }), {
		code: 'snapshot_cutoff_before_close'
	});
	assert.equal(
		await db.prepare('SELECT count(*) AS count FROM insights_snapshots').first<number>('count'),
		0
	);
});
