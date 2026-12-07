import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	isPasskeyEntryRequest,
	isPrivateAnalysisOwnerPath,
	isPrivateAnalysisWorkerRequest,
	matchesAnalysisWorkerKey,
	privateAnalysisPageTarget
} from '../../apps/web/src/lib/server/auth.ts';
import { AnalysisBatchStore, type AnalysisLease } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	privateAnalysisRun,
	privateAnalysisRuns,
	privateAnalysisWorker,
	privateAnalysisWorkerClaimNext,
	privateWatchlistRankings
} from '../../apps/web/src/lib/server/v03/private-http.ts';
import { WatchlistAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const key = 'analysis-token-is-valid-and-only-for-this-worker';
const url = '/api/v1/private-analysis/worker/' + 'a'.repeat(64);
const claimNext = '/api/v1/private-analysis/worker/claim-next';
const rankings = '/api/v1/private-analysis/watchlist/rankings';
const origin = new URL('https://trendivis.example');

function requestEvent(
	path: string,
	{
		body,
		owner = false,
		worker = false,
		requestOrigin,
		params = {}
	}: {
		body?: Record<string, unknown>;
		owner?: boolean;
		worker?: boolean;
		requestOrigin?: string;
		params?: Record<string, string>;
	} = {}
) {
	const url = new URL(path, origin);
	const headers = new Headers();
	if (body) headers.set('content-type', 'application/json');
	if (requestOrigin) headers.set('origin', requestOrigin);
	return {
		request: new Request(url, {
			method: body ? 'POST' : 'GET',
			headers,
			body: body ? JSON.stringify(body) : undefined
		}),
		locals: {
			authOrigin: origin,
			passkeySession: owner ? {} : null,
			privateAnalysisWorker: worker
		},
		platform: { env: { DB: {}, HISTORY: {} } },
		params,
		url
	} as unknown as Parameters<typeof privateAnalysisWorker>[0];
}

test('limits machine authentication to canonical run commands sent as POST', () => {
	assert.equal(isPrivateAnalysisWorkerRequest('POST', claimNext), true);
	assert.equal(isPrivateAnalysisWorkerRequest('GET', claimNext), false);
	for (const action of ['claim', 'input', 'heartbeat', 'part', 'finish', 'fail']) {
		assert.equal(isPrivateAnalysisWorkerRequest('POST', `${url}/${action}`), true);
	}
	for (const path of [
		`${url}/retry`,
		`${url}/claim/`,
		`${url}/claim/extra`,
		`${claimNext}/`,
		`${claimNext}/input`,
		`${url}/claim-next`,
		claimNext.replace('claim-next', 'claim%2Dnext'),
		`${url.replace(/a{64}/, 'A'.repeat(64))}/claim`,
		'/api/v1/private-analysis/runs',
		'/api/v1/analysis/runs/fixture/claim'
	]) {
		assert.equal(isPrivateAnalysisWorkerRequest('POST', path), false);
	}
	assert.equal(isPrivateAnalysisWorkerRequest('GET', `${url}/input`), false);
});

test('requires a configured analysis key supplied only through the Bearer header', async () => {
	assert.equal(await matchesAnalysisWorkerKey(key, `Bearer ${key}`), true);
	assert.equal(await matchesAnalysisWorkerKey(undefined, `Bearer ${key}`), false);
	assert.equal(await matchesAnalysisWorkerKey(key, `Bearer ${key}x`), false);
	assert.equal(await matchesAnalysisWorkerKey(key, `Basic ${key}`), false);
	assert.equal(await matchesAnalysisWorkerKey(key, key), false);
	assert.equal(await matchesAnalysisWorkerKey(key, null), false);
});

test('keeps fixture and unrelated market routes outside the private owner scope', () => {
	const ui = '/market-data/jquants%3A72030/analysis?session=2026-12-07';
	const watchlist = '/market-data/watchlist/analysis?date=2026-12-07';
	const alerts = '/market-data/watchlist/analysis/alerts?cursor=abcdef';
	const runs = '/market-data/watchlist/analysis/runs?status=partial';
	assert.equal(isPrivateAnalysisOwnerPath(new URL(ui, origin).pathname), true);
	assert.equal(privateAnalysisPageTarget(ui), ui);
	assert.equal(isPrivateAnalysisOwnerPath(new URL(watchlist, origin).pathname), true);
	assert.equal(privateAnalysisPageTarget(watchlist), watchlist);
	assert.equal(isPrivateAnalysisOwnerPath(new URL(alerts, origin).pathname), true);
	assert.equal(privateAnalysisPageTarget(alerts), alerts);
	assert.equal(isPrivateAnalysisOwnerPath('/market-data/watchlist/analysis/alerts/other'), false);
	assert.equal(isPrivateAnalysisOwnerPath(new URL(runs, origin).pathname), true);
	assert.equal(privateAnalysisPageTarget(runs), runs);
	assert.equal(isPrivateAnalysisOwnerPath('/market-data/watchlist/analysis/runs/other'), false);
	assert.equal(isPrivateAnalysisWorkerRequest('POST', new URL(alerts, origin).pathname), false);
	assert.equal(isPrivateAnalysisOwnerPath('/market-data/watchlist'), false);
	assert.equal(isPrivateAnalysisOwnerPath('/api/v1/private-analysis/runs'), true);
	assert.equal(isPrivateAnalysisOwnerPath('/market-data/jquants%3A72030/analysis-input'), false);
	assert.equal(isPrivateAnalysisOwnerPath('/market-data/jquants%3A72030'), false);
	assert.equal(isPrivateAnalysisOwnerPath('/api/v1/analysis/rankings'), false);
	assert.equal(isPasskeyEntryRequest('POST', '/api/v1/auth/login-verify'), true);
	assert.equal(isPasskeyEntryRequest('POST', '/preferences'), false);
	for (const value of [
		`https://example.net${ui}`,
		`//example.net${ui}`,
		`/\\example.net${ui}`,
		'/market-data%2Fjquants%3A72030%2Fanalysis',
		'/market-data/jquants%3A72030%2Ftest/analysis',
		'/api/v1/private-analysis/runs'
	]) {
		assert.equal(privateAnalysisPageTarget(value), null);
	}
});

test('handler identity fences keep an owner session and the worker identity separate', async () => {
	const runs = '/api/v1/private-analysis/runs';
	assert.equal((await privateAnalysisRuns(requestEvent(runs, { worker: true }))).status, 401);
	assert.equal(
		(await privateAnalysisRun(requestEvent(`${runs}/one`, { owner: true, params: { run: 'one' } })))
			.status,
		404
	);
	assert.equal(
		(
			await privateAnalysisRuns(
				requestEvent(runs, { owner: true, requestOrigin: 'https://elsewhere.example', body: {} })
			)
		).status,
		403
	);
	assert.equal(
		(await privateAnalysisWorker(requestEvent(`${url}/claim`, { owner: true, body: {} }))).status,
		401
	);
	const run = 'a'.repeat(64);
	const badInput = await privateAnalysisWorker(
		requestEvent(`${url}/input`, {
			body: {},
			worker: true,
			params: { run, action: 'input' }
		})
	);
	assert.equal(badInput.status, 409);
	const failure = (await badInput.json()) as { error: { code: string } };
	assert.equal(failure.error.code, 'invalid_lease');
	const badClaim = await privateAnalysisWorker(
		requestEvent(`${url}/claim`, {
			body: { leaseToken: key },
			worker: true,
			params: { run, action: 'claim' }
		})
	);
	assert.equal(badClaim.status, 400);
});

test('private watchlist rankings require an owner session on the configured origin', async (t) => {
	const readPage = t.mock.method(WatchlistAnalysisWorkspace.prototype, 'rankingPage');
	assert.equal(isPrivateAnalysisOwnerPath(rankings), true);
	assert.equal(isPrivateAnalysisWorkerRequest('GET', rankings), false);
	assert.equal(isPrivateAnalysisWorkerRequest('POST', rankings), false);
	assert.equal(privateAnalysisPageTarget(rankings), null);
	for (const path of [
		`${rankings}/`,
		`${rankings}/latest`,
		rankings.replace('watchlist/', 'watchlist%2F')
	]) {
		assert.equal(isPrivateAnalysisOwnerPath(path), false);
	}
	for (const event of [requestEvent(rankings), requestEvent(rankings, { worker: true })]) {
		assert.equal((await privateWatchlistRankings(event)).status, 401);
	}
	const wrongOrigin = requestEvent(`https://elsewhere.example${rankings}`, { owner: true });
	assert.equal((await privateWatchlistRankings(wrongOrigin)).status, 403);
	assert.equal(readPage.mock.callCount(), 0);
});

test('rejects malformed watchlist ranking filters and mismatched cursors before reading storage', async (t) => {
	const readPage = t.mock.method(WatchlistAnalysisWorkspace.prototype, 'rankingPage');
	const run = 'a'.repeat(64);
	for (const [query, code] of [
		['date=2026-02-30', 'invalid_date'],
		['direction=bullish', 'invalid_direction'],
		['limit=0', 'invalid_limit'],
		['limit=101', 'invalid_limit'],
		['limit=1.5', 'invalid_limit'],
		['cursor=!', 'invalid_cursor'],
		[`cursor=${encodeURIComponent(btoa(`${run}|all|4001`))}`, 'invalid_cursor'],
		[`cursor=${encodeURIComponent(btoa(`${run}|all|0`))}`, 'invalid_cursor'],
		[`direction=bear&cursor=${encodeURIComponent(btoa(`${run}|bull|12`))}`, 'invalid_cursor']
	] as const) {
		const response = await privateWatchlistRankings(
			requestEvent(`${rankings}?${query}`, { owner: true })
		);
		assert.equal(response.status, 400, query);
		assert.equal(((await response.json()) as { error: { code: string } }).error.code, code, query);
	}
	assert.equal(readPage.mock.callCount(), 0);
});

test('uses a ranking cursor to pin the next request to the same publication, filter and rank', async (t) => {
	const runKey = 'a'.repeat(64);
	const session = '2026-12-10';
	const meta = { runKey, session };
	const readPage = t.mock.method(WatchlistAnalysisWorkspace.prototype, 'rankingPage', async () => ({
		items: [],
		nextRank: 12,
		meta
	}));
	const filter = `date=${session}&direction=conflict&limit=5`;
	const first = await privateWatchlistRankings(
		requestEvent(`${rankings}?${filter}`, { owner: true })
	);
	assert.equal(first.status, 200);
	const page = (await first.json()) as { cursor: string };
	assert.equal(page.cursor, btoa(`${runKey}|conflict|12`));
	const repeated = await privateWatchlistRankings(
		requestEvent(`${rankings}?${filter}&cursor=${encodeURIComponent(page.cursor)}`, { owner: true })
	);
	assert.equal(repeated.status, 200);
	assert.deepEqual(
		readPage.mock.calls.map(({ arguments: args }) => args[0]),
		[
			{ session, runKey: undefined, direction: 'conflict', after: 0, limit: 5 },
			{ session, runKey, direction: 'conflict', after: 12, limit: 5 }
		]
	);
});

test('claim-next accepts an empty worker request and returns either a lease or no content', async (t) => {
	const lease: AnalysisLease = {
		run: { runKey: 'b'.repeat(64) } as AnalysisLease['run'],
		leaseToken: 'example-lease',
		leaseExpiresAt: '2026-12-07T09:00:00.000Z'
	};
	const replies = [lease, null];
	const claim = t.mock.method(
		AnalysisBatchStore.prototype,
		'claimNext',
		async () => replies.shift() ?? null
	);
	const owner = await privateAnalysisWorkerClaimNext(
		requestEvent(claimNext, { owner: true, body: {} })
	);
	assert.equal(owner.status, 401);
	const extra = await privateAnalysisWorkerClaimNext(
		requestEvent(claimNext, { worker: true, body: { credential: key } })
	);
	assert.equal(extra.status, 400);
	assert.equal((await extra.text()).includes(key), false);
	assert.equal(claim.mock.callCount(), 0);
	const available = await privateAnalysisWorkerClaimNext(
		requestEvent(claimNext, { worker: true, body: {} })
	);
	assert.equal(available.status, 200);
	assert.deepEqual(await available.json(), lease);
	const empty = await privateAnalysisWorkerClaimNext(
		requestEvent(claimNext, { worker: true, body: {} })
	);
	assert.equal(empty.status, 204);
	assert.equal(await empty.text(), '');
	assert.equal(claim.mock.callCount(), 2);
});
