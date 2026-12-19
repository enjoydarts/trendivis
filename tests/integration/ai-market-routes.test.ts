import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
	createServer,
	type ViteDevServer
} from '../../apps/web/node_modules/vite/dist/node/index.js';

const db = {
	prepare() {
		const statement = {
			bind() {
				return statement;
			},
			async first() {
				return null;
			},
			async all() {
				return { results: [] };
			},
			async run() {
				return { meta: { changes: 0 } };
			}
		};
		return statement;
	},
	async batch() {
		return [];
	}
} as unknown as D1Database;
const history = {} as R2Bucket;
let vite: ViteDevServer;
let getAnalyses: (event: never) => Promise<Response>;
let postAnalysis: (event: never) => Promise<Response>;
const originalCwd = process.cwd();
const authOrigin = new URL('https://trendivis.example.test');
const signedIn = { tokenHash: 'fixture-session', issuedAt: Date.now() };

before(async () => {
	process.chdir(new URL('../../apps/web/', import.meta.url).pathname);
	vite = await createServer({
		configFile: 'vite.config.ts',
		server: { middlewareMode: true, hmr: false, ws: false },
		// Only SSR handlers are loaded. Avoid starting a client pre-bundle that can outlive this test.
		optimizeDeps: { noDiscovery: true, include: [], exclude: ['svelte'] },
		appType: 'custom',
		logLevel: 'silent'
	});
	const handlers = (await vite.ssrLoadModule(
		'/src/routes/api/v1/insights/analyses/[...segments]/+server.ts'
	)) as {
		GET: typeof getAnalyses;
		POST: typeof postAnalysis;
	};
	getAnalyses = handlers.GET;
	postAnalysis = handlers.POST;
});

after(async () => {
	await vite.close();
	process.chdir(originalCwd);
});

function event(
	method: 'GET' | 'POST',
	options: {
		mode?: string;
		session?: typeof signedIn | null;
		body?: string;
		requestKey?: string;
		segments?: string;
	} = {}
) {
	const url = new URL('/api/v1/insights/analyses', authOrigin);
	const headers = new Headers();
	if (options.requestKey) headers.set('Idempotency-Key', options.requestKey);
	const request = new Request(url, {
		method,
		headers,
		...(method === 'POST' ? { body: options.body ?? '{}' } : {})
	});
	return {
		request,
		url,
		params: { segments: options.segments ?? '' },
		platform: { env: { DB: db, HISTORY: history, INSIGHTS_MODE: options.mode ?? 'private' } },
		locals: {
			authOrigin: options.session === null ? null : authOrigin,
			passkeySession: options.session === undefined ? signedIn : options.session
		}
	};
}

async function response(result: Response) {
	return { status: result.status, body: (await result.json()) as Record<string, unknown> };
}

test('AI analysis API rejects unauthenticated sessions and demo mode before processing requests', async () => {
	const noSession = await response(await getAnalyses(event('GET', { session: null }) as never));
	assert.equal(noSession.status, 401);
	assert.deepEqual(
		noSession.body.error && (noSession.body.error as Record<string, unknown>).code,
		'authentication_required'
	);

	const demo = await response(
		await postAnalysis(
			event('POST', {
				mode: 'demo',
				body: '{"kind":"instrument"}',
				requestKey: 'demo-key-0001'
			}) as never
		)
	);
	assert.equal(demo.status, 401);
	assert.equal((demo.body.error as Record<string, unknown>).code, 'authentication_required');
});

test('AI analysis API requires an idempotency key and rejects malformed request payloads', async () => {
	const missingKey = await response(await postAnalysis(event('POST') as never));
	assert.equal(missingKey.status, 400);
	assert.equal((missingKey.body.error as Record<string, unknown>).code, 'idempotency_required');

	const malformed = await response(
		await postAnalysis(event('POST', { body: '{', requestKey: 'invalid-json-001' }) as never)
	);
	assert.equal(malformed.status, 400);
	assert.equal((malformed.body.error as Record<string, unknown>).code, 'invalid_input');

	const badKind = await response(
		await postAnalysis(
			event('POST', {
				body: JSON.stringify({ kind: 'unsupported', market: 'JP', subjects: ['TOPIX'] }),
				requestKey: 'invalid-kind-001'
			}) as never
		)
	);
	assert.equal(badKind.status, 400);
	assert.equal((badKind.body.error as Record<string, unknown>).code, 'invalid_input');
});

test('authenticated history route returns an empty private ledger and rejects malformed run paths', async () => {
	const listing = await response(await getAnalyses(event('GET') as never));
	assert.equal(listing.status, 200);
	assert.deepEqual(listing.body, { items: [], nextCursor: null });

	const malformedId = await response(
		await getAnalyses(event('GET', { segments: 'not-a-run-id' }) as never)
	);
	assert.equal(malformedId.status, 404);
	assert.equal((malformedId.body.error as Record<string, unknown>).code, 'not_found');
});
