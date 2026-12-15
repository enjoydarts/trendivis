import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { InsightsFilters } from '@trendivis/contracts';
import {
	InsightsError,
	insightsContext,
	listSaved,
	markSavedSeen,
	pageItems,
	parseFilters,
	removeSaved,
	saveCompany,
	updateSavedMemo
} from '../../apps/web/src/lib/server/insights/service.ts';
import { GET as insightsGet } from '../../apps/web/src/routes/api/v1/insights/[...path]/+server.ts';
import { buildUsInsightsSnapshot } from '../../apps/web/src/lib/server/insights/us-snapshot.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let history: R2Bucket;
let owner: ReturnType<typeof insightsContext>;
let fixture: ReturnType<typeof insightsContext>;
const primary = {
	market: 'JP',
	instrumentId: 'demo-jp-a',
	snapshotId: 'demo-jp-20261211-r1',
	goals: ['B'],
	budgetYen: '100000'
};

before(async () => {
	db = await runtime.getD1Database('DB');
	history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
	for (const file of [
		'062_insights_saved.sql',
		'063_insights_snapshots.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql',
		'068_exchange_calendar_years.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((part) => part.trim())
				.map((part) => db.prepare(part))
		);
	}
	owner = insightsContext({
		db,
		insightsMode: 'demo',
		authOrigin: new URL('https://trendivis.example'),
		passkeySession: { tokenHash: 'session' }
	});
	fixture = insightsContext({ db, insightsMode: 'demo', authOrigin: null, passkeySession: null });
});

beforeEach(async () => {
	await db.prepare('DELETE FROM insights_saved_company').run();
});

after(async () => {
	await runtime.dispose();
});

function apiEvent(
	path: string,
	search = '',
	authOrigin: URL | null = null,
	passkeySession: unknown = null,
	mode: 'demo' | 'private' = 'demo'
) {
	const url = new URL(`/api/v1/insights/${path}${search}`, 'http://127.0.0.1:5173');
	return {
		request: new Request(url),
		url,
		params: { path },
		platform: { env: { DB: db, HISTORY: history, INSIGHTS_MODE: mode } },
		locals: { authOrigin, passkeySession }
	};
}

test('demo mode has an isolated fixture owner and requires a passkey in authenticated installations', () => {
	assert.throws(
		() => insightsContext({ db, insightsMode: 'private', authOrigin: null, passkeySession: null }),
		{ status: 401 }
	);
	assert.throws(
		() =>
			insightsContext({
				db,
				insightsMode: 'demo',
				authOrigin: new URL('https://trendivis.example'),
				passkeySession: null
			}),
		{ status: 401 }
	);
	assert.notEqual(owner.owner, fixture.owner);
});

test('search parsing rejects market and currency combinations outside the public contract', () => {
	assert.throws(() => parseFilters(new URLSearchParams('market=JP&budgetUsd=20')), { status: 400 });
	assert.throws(() => parseFilters(new URLSearchParams('market=US&budgetYen=20&budgetUsd=20')), {
		status: 400
	});
	assert.throws(() => parseFilters(new URLSearchParams('market=JP&goals=Q')), { status: 400 });
	assert.equal(
		parseFilters(new URLSearchParams('market=JP&budgetYen=100000&budgetUsd=')).budgetYen,
		100_000
	);
	assert.equal(
		parseFilters(new URLSearchParams('market=US&budgetYen=&budgetUsd=25')).budgetUsd,
		25
	);
});

test('UTF-8 search cursors stay bound to the query, snapshot and sort', () => {
	const filters: InsightsFilters = { q: '東京部品', goals: [], sort: 'code_asc' };
	const rows = Array.from({ length: 51 }, (_, index) => index);
	const first = pageItems(rows, 'snapshot-a', filters, null, 25);
	assert.equal(first.items.length, 25);
	assert.ok(first.nextCursor);
	const second = pageItems(rows, 'snapshot-a', filters, first.nextCursor, 25);
	assert.deepEqual(second.items, rows.slice(25, 50));
	assert.throws(() => pageItems(rows, 'snapshot-b', filters, first.nextCursor, 25), {
		status: 400
	});
	assert.throws(
		() => pageItems(rows, 'snapshot-a', { ...filters, sort: 'yield_desc' }, first.nextCursor, 25),
		{ status: 400 }
	);
});

test('saved rows isolate owner and mode, use optimistic versions and track confirmation', async () => {
	await saveCompany(fixture, primary);
	assert.equal((await listSaved(owner)).length, 0);
	assert.equal((await listSaved(fixture)).length, 1);
	const duplicate = await saveCompany(fixture, primary);
	assert.equal(duplicate.version, 1);
	await assert.rejects(
		updateSavedMemo(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			version: 2,
			memo: 'stale'
		}),
		{ status: 409 }
	);
	const writes = await Promise.allSettled([
		updateSavedMemo(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			version: 1,
			memo: '次回決算を確認'
		}),
		updateSavedMemo(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			version: 1,
			memo: '利益率を確認'
		})
	]);
	assert.equal(writes.filter((result) => result.status === 'fulfilled').length, 1);
	assert.equal(writes.filter((result) => result.status === 'rejected').length, 1);
	const saved = (await listSaved(fixture))[0]!;
	assert.equal(saved.version, 2);
	assert.ok(saved.memo.length > 0);
	await markSavedSeen(fixture, {
		market: 'JP',
		instrumentId: primary.instrumentId,
		snapshotId: primary.snapshotId
	});
	assert.equal((await listSaved(fixture))[0]?.seenSnapshotId, primary.snapshotId);
	await assert.rejects(
		removeSaved(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			version: 2,
			confirmMemo: false
		}),
		{ status: 409 }
	);
	assert.deepEqual(
		await removeSaved(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			version: 2,
			confirmMemo: true
		}),
		{ removed: true }
	);
	assert.deepEqual(
		await removeSaved(fixture, {
			market: 'JP',
			instrumentId: primary.instrumentId,
			confirmMemo: false
		}),
		{ removed: true }
	);
});

test('the same company cannot be created twice concurrently', async () => {
	const writes = await Promise.allSettled([
		saveCompany(fixture, primary),
		saveCompany(fixture, primary)
	]);
	assert.ok(
		writes.every(
			(result) => result.status === 'fulfilled' || result.reason instanceof InsightsError
		)
	);
	assert.equal((await listSaved(fixture)).length, 1);
});

test('API returns compact top-level list records and rejects bad budgets and unauthenticated owner mode', async () => {
	const query =
		'?market=JP&snapshotId=demo-jp-20261211-r1&goals=B&budgetYen=100000&q=%E8%92%BC%E6%B3%A2&limit=25';
	const response = await insightsGet(apiEvent('companies', query) as never);
	assert.equal(response.status, 200);
	const result = (await response.json()) as { items: Array<Record<string, unknown>> };
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0]?.instrumentId, 'demo-jp-a');
	assert.equal(result.items[0]?.name, '蒼波部品');
	assert.equal('company' in result.items[0]!, false);
	assert.equal('chart' in result.items[0]!, false);
	const invalidBudget = await insightsGet(
		apiEvent('companies', '?market=JP&snapshotId=demo-jp-20261211-r1&budgetUsd=100') as never
	);
	assert.equal(invalidBudget.status, 400);
	const unauthenticated = await insightsGet(
		apiEvent('market', '', new URL('https://trendivis.example')) as never
	);
	assert.equal(unauthenticated.status, 401);
	const evidence = await insightsGet(
		apiEvent(
			'evidence/demo-us-20261211-r2:demo-us-a:B',
			'?market=US&snapshotId=demo-us-20261211-r2&goals=B&budgetUsd=150'
		) as never
	);
	assert.equal(evidence.status, 200);
	const evidenceResult = (await evidence.json()) as { formula: string; unit: string };
	assert.equal(evidenceResult.formula, 'close × 1 ≤ budgetUsd');
	assert.equal(evidenceResult.unit, 'USD');
});

test('private API publishes one market independently and retains old version links and isolated saves', async () => {
	const origin = new URL('https://trendivis.example');
	const passkey = { tokenHash: 'session' };
	const event = (path: string, search = '') =>
		apiEvent(path, search, origin, passkey, 'private') as never;
	const privateOwner = insightsContext({
		db,
		history,
		authOrigin: origin,
		passkeySession: passkey,
		insightsMode: 'private'
	});
	assert.equal(
		(await insightsGet(apiEvent('market', '', origin, null, 'private') as never)).status,
		401
	);
	assert.equal((await insightsGet(event('market'))).status, 202);
	const archive = {
		version: 1,
		session: '2026-11-27',
		historyFrom: '2026-11-25',
		cutoff: '2026-11-27T18:30:00Z',
		listings: [
			{
				securityId: 'example',
				symbol: 'EXAM',
				name: 'Example Corp',
				venue: 'NYSE',
				product: 'common_stock',
				currency: 'USD'
			}
		],
		prices: [{ securityId: 'example', bars: [['2026-11-27', 120, 500]] }]
	};
	const snapshot = await buildUsInsightsSnapshot(archive, Date.parse('2026-11-28T00:00:00Z'));
	assert.ok(privateOwner.store);
	await privateOwner.store.publish(snapshot);
	const response = await insightsGet(event('market'));
	assert.equal(response.status, 200);
	const payload = (await response.json()) as {
		markets: { market: string; status: string; scope?: string }[];
	};
	assert.deepEqual(
		payload.markets.map(({ market, status, scope }) => [market, status, scope]),
		[
			['JP', 'preparing', undefined],
			['US', 'ready', 'imported']
		]
	);
	const old = '?market=US&snapshotId=' + snapshot.id;
	const next = await buildUsInsightsSnapshot(
		{
			...archive,
			cutoff: '2026-11-27T19:00:00Z',
			prices: [{ securityId: 'example', bars: [['2026-11-27', 130, 500]] }]
		},
		Date.parse('2026-11-28T00:00:00Z')
	);
	await privateOwner.store.publish(next);
	const oldResponse = await insightsGet(event('companies/us:example', old));
	assert.equal(oldResponse.status, 200);
	assert.equal(((await oldResponse.json()) as { close: number }).close, 120);
	await saveCompany(privateOwner, {
		market: 'US',
		instrumentId: 'us:example',
		snapshotId: snapshot.id,
		goals: ['B'],
		budgetUsd: '120'
	});
	const freshContext = insightsContext({
		db,
		history,
		authOrigin: origin,
		passkeySession: passkey,
		insightsMode: 'private'
	});
	const saved = await listSaved(freshContext);
	assert.equal(saved[0].snapshotId, next.id);
	assert.equal(saved[0].changeState, 'changed');
	assert.equal((await listSaved(owner)).length, 0);
});
