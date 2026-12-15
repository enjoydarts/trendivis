import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import {
	executeAnalysis,
	findAnalysis,
	startAnalysis,
	type AnalysisEnv
} from '../../apps/web/src/lib/server/ai-market/runs.ts';
import {
	isOpenRouterMarketDataEnabled,
	maySendMarketData,
	setOpenRouterMarketDataEnabled
} from '../../apps/web/src/lib/server/ai-market/data-policy.ts';
import { readAiCosts } from '../../apps/web/src/lib/server/ai-market/accounting.ts';
import { buildMarketContext } from '../../apps/web/src/lib/server/ai-market/context.ts';
import { searchOpenRouterModels } from '../../apps/web/src/lib/server/ai-market/model-catalog.ts';
import { saveTaskSetting } from '../../apps/web/src/lib/server/ai-market/settings.ts';
import {
	resolveOpenRouterApiKey,
	saveOpenRouterApiKey
} from '../../apps/web/src/lib/server/ai-market/credentials.ts';
import { loadMarketVaultKey } from '../../apps/web/src/lib/server/market-vault.ts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import type { InsightsSnapshot } from '@trendivis/contracts';

const mf = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null) } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let env: AnalysisEnv;
const owner = 'owner:1';
const context = {
	kind: 'instrument',
	market: 'JP',
	session_date: '2026-12-11',
	as_of: '2026-12-11T09:00:00Z',
	subjects: ['fixture:1'],
	datasets: ['jp-equity'],
	evidence: {
		close: { value: 120, chart_key: 'price' },
		sma20: { value: 118, chart_key: 'sma20' },
		rsi14: { value: 64, chart_key: 'rsi14' }
	},
	source_ids: ['fixture']
};
const subject = { kind: 'instrument', market: 'JP', subjects: ['fixture:1'] } as const;
const parent = 'parent-fixture';
const price = { input: '0.30', output: '1.00', cacheRead: '0.03' };

before(async () => {
	env = {
		DB: (await mf.getD1Database('DB')) as unknown as D1Database,
		HISTORY: (await mf.getR2Bucket('HISTORY')) as unknown as R2Bucket,
		TRENDIVIS_OPENROUTER_KEY: 'fixture-key'
	};
	for (const file of [
		'008_passkeys.sql',
		'063_insights_snapshots.sql',
		'068_exchange_calendar_years.sql',
		'070_insights_snapshot_catalogs.sql',
		'071_insights_snapshot_security_catalog.sql',
		'072_market_data_capabilities.sql',
		'073_ai_market_analysis.sql',
		'074_openrouter_route_prices.sql',
		'075_openrouter_credentials.sql',
		'076_openrouter_auto_routing.sql',
		'082_ai_market_data_sharing.sql'
	]) {
		const sql = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await env.DB.batch(
			sql
				.split(/;\s*(?:\n|$)/)
				.map((part) => part.trim())
				.filter(Boolean)
				.map((sql) => env.DB.prepare(sql))
		);
	}
	await env.DB.batch([
		env.DB.prepare("UPDATE ai_connections SET enabled=1 WHERE provider='openrouter'"),
		env.DB.prepare(
			`INSERT INTO ai_models VALUES ('openrouter','org/fixture','Fixture','{}',1,'2026-01-01')`
		),
		env.DB.prepare(
			`INSERT INTO ai_price_versions VALUES ('p1','openrouter','org/fixture','2026-01-01','https://example.test/prices',?,'fixture-host')`
		).bind(JSON.stringify(price)),
		env.DB
			.prepare(`INSERT INTO ai_task_settings(task,provider,model,max_output_tokens,enabled,updated_at,upstream_provider)
			VALUES ('instrument','openrouter','org/fixture',400,1,'2026-01-01','fixture-host')`),
		env.DB.prepare(
			'INSERT INTO ai_budget_policy VALUES (1,2000000000000,10000000000000,500000000000,10,2)'
		),
		env.DB.prepare(
			"INSERT INTO ai_input_snapshots VALUES ('input-hash','instrument','fixture:1','JP','2026-12-11','2026-12-11T09:00:00Z',?,'[]')"
		).bind(JSON.stringify(context)),
		env.DB.prepare(
			"INSERT INTO ai_market_runs(id,snapshot_hash,owner,cache_key,requested_at,status) VALUES (?,'input-hash',?,'history','2026-12-11T09:00:00Z','blocked')"
		).bind(parent, owner)
	]);
});
after(async () => mf.dispose());

test('honors the owner sharing preference without changing provider permission records', async () => {
	const db = env.DB;
	const indexCapability = "WHERE dataset='us-index'";
	const setIndexPermission = (status: string) =>
		db
			.prepare(`UPDATE market_data_capabilities SET external_llm_allowed=? ${indexCapability}`)
			.bind(status);
	const legacyPermission =
		"WHERE dataset='us-index' AND recipient='openrouter' AND upstream_provider='auto'";
	try {
		assert.equal(await isOpenRouterMarketDataEnabled(db), false);
		assert.equal(await maySendMarketData(db, ['jp-equity'], 'openrouter', 'auto'), false);
		await db.batch([
			setIndexPermission('available'),
			db.prepare(
				"INSERT INTO market_data_llm_permissions VALUES ('us-index','openrouter','auto','2026-01-01','fixture-only')"
			)
		]);
		assert.equal(await isOpenRouterMarketDataEnabled(db), true);
		assert.equal(await maySendMarketData(db, ['us-index'], 'openrouter', 'auto'), true);
		await setOpenRouterMarketDataEnabled(db, false);
		assert.equal(await isOpenRouterMarketDataEnabled(db), false);
		assert.equal(await maySendMarketData(db, ['us-index'], 'openrouter', 'auto'), false);
		assert.equal(
			await db
				.prepare(`SELECT evidence FROM market_data_llm_permissions ${legacyPermission}`)
				.first('evidence'),
			'fixture-only'
		);
		await setOpenRouterMarketDataEnabled(db, true);
		assert.equal(await isOpenRouterMarketDataEnabled(db), true);
		assert.equal(
			await maySendMarketData(db, ['jp-equity', 'us-index'], 'openrouter', 'auto'),
			true
		);
		assert.equal(await maySendMarketData(db, ['fx'], 'openrouter', 'auto'), false);
		assert.equal(await maySendMarketData(db, ['jp-equity'], 'openrouter', 'fixture-host'), false);
		assert.equal(
			await db
				.prepare(
					"SELECT external_llm_allowed FROM market_data_capabilities WHERE dataset='jp-equity'"
				)
				.first('external_llm_allowed'),
			'unknown'
		);
		await setIndexPermission('unavailable').run();
		assert.equal(
			await maySendMarketData(db, ['jp-equity', 'us-index'], 'openrouter', 'auto'),
			false
		);
	} finally {
		await db.batch([
			db.prepare("DELETE FROM ai_market_data_sharing WHERE id='owner'"),
			db.prepare(`DELETE FROM market_data_llm_permissions ${legacyPermission}`),
			setIndexPermission('unknown')
		]);
	}
});

function selectionFromRequest(body: unknown) {
	const request = body as {
		response_format: {
			json_schema: {
				strict: boolean;
				schema: {
					properties: { lead: { enum: string[] } };
					additionalProperties: boolean;
				};
			};
		};
	};
	const { schema, strict } = request.response_format.json_schema;
	assert.equal(strict, true);
	assert.equal(schema.additionalProperties, false);
	assert.deepEqual(Object.keys(schema.properties), ['lead', 'focus', 'contrast', 'watch']);
	const [lead, ...rest] = schema.properties.lead.enum;
	assert.ok(lead);
	return { lead, focus: rest.slice(0, 2), contrast: [], watch: [lead] };
}
function fixtureResponse(value: unknown): typeof fetch {
	return async (input, init) => {
		const content =
			value === undefined ? selectionFromRequest(await new Request(input, init).json()) : value;
		return Response.json({
			id: 'fixture-response',
			model: 'org/fixture',
			provider: 'fixture-host',
			choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
			usage: { prompt_tokens: 3000, completion_tokens: 800, cost: 0.00143 }
		});
	};
}

test('unconfirmed data is blocked before any request and the owner sees the reason', async () => {
	const run = await startAnalysis(
		env,
		owner,
		{ ...subject, subjects: [...subject.subjects] },
		{ parent, requestKey: 'blocked-1' }
	);
	assert.equal(run.status, 'blocked');
	await executeAnalysis(env, run.id, async () => assert.fail('External request attempted'));
	assert.equal((await findAnalysis(env.DB, owner, run.id))?.error, 'data_policy');
	assert.equal(await findAnalysis(env.DB, 'other-owner', run.id), null);
});

test('single flight, priced attempts including validation failures, and immutable reruns', async () => {
	await env.DB.batch([
		env.DB.prepare(
			"UPDATE market_data_capabilities SET external_llm_allowed='available' WHERE dataset='jp-equity'"
		),
		env.DB.prepare(
			"INSERT INTO market_data_llm_permissions(dataset,recipient,upstream_provider,verified_at,evidence) VALUES ('jp-equity','openrouter','fixture-host','2026-01-01','fixture-only')"
		)
	]);
	assert.equal(
		await maySendMarketData(env.DB, ['jp-equity', 'us-equity'], 'openrouter', 'fixture-host'),
		false
	);
	assert.equal(await maySendMarketData(env.DB, ['jp-equity'], 'openrouter', 'fixture-host'), true);
	const request = { ...subject, subjects: [...subject.subjects] };
	const [first, second] = await Promise.all([
		startAnalysis(env, owner, request, { parent, requestKey: 'valid-key-1' }),
		startAnalysis(env, owner, request, { parent, requestKey: 'valid-key-2' })
	]);
	assert.equal(first.id, second.id);
	let calls = 0;
	const mock = fixtureResponse(undefined);
	await Promise.all([
		executeAnalysis(env, first.id, async (...args) => {
			calls++;
			return mock(...args);
		}),
		executeAnalysis(env, first.id, async (...args) => {
			calls++;
			return mock(...args);
		})
	]);
	assert.equal(calls, 1);
	const approved = await findAnalysis(env.DB, owner, first.id);
	assert.equal(approved?.status, 'succeeded');
	assert.equal(approved?.calls[0]?.cost_pico, 1_430_000_000);
	const rerun = await startAnalysis(env, owner, request, {
		parent: first.id,
		force: true,
		requestKey: 'bad-output-1'
	});
	await executeAnalysis(
		env,
		rerun.id,
		fixtureResponse({
			lead: '株価が１００円なので今すぐ買うべきです。',
			focus: [],
			contrast: [],
			watch: []
		})
	);
	const failed = await findAnalysis(env.DB, owner, rerun.id);
	assert.equal(failed?.error, 'validation_schema');
	assert.equal(failed?.calls[0]?.error_code, 'validation_schema');
	assert.equal(failed?.result, null);
	assert.deepEqual((await findAnalysis(env.DB, owner, first.id))?.result, approved?.result);
	const costs = await readAiCosts(env.DB, new URLSearchParams());
	assert.equal(costs.knownUsd, '0.002860000000');
	assert.equal(costs.ledger.length, 2);
});

test('blocks a legacy direct connection while retaining its history', async () => {
	await env.DB.batch([
		env.DB.prepare("INSERT INTO ai_connections(provider,enabled) VALUES ('openai',1)"),
		env.DB.prepare(
			"INSERT INTO ai_models VALUES ('openai','legacy','Fixture','{}',1,'2026-01-01')"
		),
		env.DB.prepare(
			"INSERT INTO ai_price_versions VALUES ('old','openai','legacy','2026-01-01','https://example.test',?,NULL)"
		).bind(JSON.stringify(price)),
		env.DB.prepare(
			"INSERT INTO market_data_llm_permissions(dataset,recipient,verified_at,evidence) VALUES ('jp-equity','openai','2026-01-01','fixture-only')"
		),
		env.DB.prepare(
			"UPDATE ai_task_settings SET provider='openai',model='legacy',upstream_provider=NULL WHERE task='instrument'"
		)
	]);
	try {
		const request = { ...subject, subjects: [...subject.subjects] };
		const run = await startAnalysis(
			{ ...env, TRENDIVIS_OPENAI_KEY: 'fixture-key' },
			owner,
			request,
			{
				parent,
				force: true,
				requestKey: 'blocked-legacy-route'
			}
		);
		assert.equal(run.status, 'blocked');
		await executeAnalysis(env, run.id, async () => assert.fail('Legacy provider used'));
		assert.deepEqual((await findAnalysis(env.DB, owner, run.id))?.calls, []);
		assert.ok(await findAnalysis(env.DB, owner, parent));
	} finally {
		await env.DB.prepare(
			"UPDATE ai_task_settings SET provider='openrouter',model='org/fixture',upstream_provider='fixture-host' WHERE task='instrument'"
		).run();
	}
});

test('uses only the historical snapshot and revisions published by the requested cutoff', async () => {
	const store = new InsightsSnapshotStore(env.DB, env.HISTORY);
	const instrument = {
		id: 'jquants:12340',
		issuerId: '1234',
		code: '1234',
		name: 'Fixture',
		venue: 'Prime',
		sector: '3600',
		sectorName: 'Fixture sector',
		close: 100,
		previousAdjustedClose: 98,
		dividendPerShare: null,
		revenue: null,
		previousRevenue: null,
		operatingProfit: null,
		previousOperatingProfit: null,
		equityRatio: null,
		peerEquity: null,
		per: null,
		peerPer: null,
		average25: null,
		priorAverage25: null,
		chart: [{ date: '2026-08-20', close: 100 }]
	};
	const snapshot: InsightsSnapshot = {
		id: 'historical-fixture-1',
		market: 'JP',
		scope: 'full',
		timeZone: 'Asia/Tokyo',
		session: '2026-08-20',
		cutoff: '2026-08-20T10:00:00Z',
		fx: null,
		benchmark: null,
		companies: [instrument]
	};
	await store.publish(snapshot);
	await store.publish({
		...snapshot,
		id: 'historical-fixture-2',
		cutoff: '2026-08-20T12:00:00Z',
		companies: [{ ...instrument, close: 108, chart: [{ date: snapshot.session, close: 108 }] }]
	});
	const request = { kind: 'historical', market: 'JP', subjects: [instrument.id] } as const;
	const historical = await buildMarketContext(env.DB, env.HISTORY, {
		...request,
		subjects: [...request.subjects],
		asOf: '2026-08-20T11:00:00.000Z'
	});
	assert.deepEqual(historical.context.source_ids, [snapshot.id]);
	assert.equal(historical.context.evidence.close?.value, 100);
	assert.deepEqual(historical.charts[0]?.points, [{ session: snapshot.session, close: 100 }]);
	await assert.rejects(
		buildMarketContext(env.DB, env.HISTORY, {
			...request,
			subjects: [...request.subjects],
			asOf: '2099-01-01T00:00:00.000Z'
		}),
		/過去の基準日時/
	);
});

test('uses model price ceilings with OpenRouter automatic routing', async () => {
	const task = {
		task: 'instrument',
		model: 'org/fixture',
		maxOutputTokens: 500,
		enabled: true
	} as const;
	const endpoint = {
		tag: 'price-host',
		provider_name: 'Price Host',
		pricing: { prompt: '0.00000025', completion: '0.000002', request: '0' },
		supported_parameters: ['structured_outputs']
	};
	const fetcher: typeof fetch = async () =>
		Response.json({
			data: {
				endpoints: [
					endpoint,
					{
						...endpoint,
						tag: 'price-host/variant',
						pricing: { ...endpoint.pricing, completion: '0.000003' }
					},
					{
						...endpoint,
						tag: 'request-fee',
						pricing: { ...endpoint.pricing, request: '0.01', completion: '0.0001' }
					}
				]
			}
		});
	await saveTaskSetting(env.DB, task, fetcher);
	const saved = await env.DB.prepare(
		"SELECT rates_json FROM ai_price_versions WHERE upstream_provider='auto'"
	).first<string>('rates_json');
	assert.deepEqual(JSON.parse(saved!), { input: '0.25', output: '3' });
	await env.DB.prepare(
		"INSERT INTO market_data_llm_permissions VALUES ('jp-equity','openrouter','auto','2026-01-01','fixture-only')"
	).run();
	assert.equal(await maySendMarketData(env.DB, ['jp-equity'], 'openrouter', 'auto'), true);
	await saveTaskSetting(env.DB, task, fetcher);
	const count = await env.DB.prepare(
		"SELECT count(*) FROM ai_price_versions WHERE upstream_provider='auto'"
	).first<number>('count(*)');
	assert.equal(count, 1);
});

test('saves and rotates the OpenRouter key with a fresh passkey and uses the encrypted key for inference', async () => {
	const vaultSecret = Buffer.alloc(32, 17).toString('base64');
	const key = await loadMarketVaultKey(vaultSecret);
	assert.ok(key);
	const session = { tokenHash: 'openrouter-fixture-session', issuedAt: Date.now() };
	await env.DB.batch([
		env.DB.prepare("INSERT INTO passkey_owner VALUES (1,'fixture-owner')"),
		env.DB.prepare(
			`INSERT INTO passkey_credentials
			(id,label,public_key,sign_count,transports,created_at)
			VALUES ('fixture-credential','fixture',x'00',0,'[]',?)`
		).bind(session.issuedAt),
		env.DB.prepare("INSERT INTO passkey_sessions VALUES (?,'fixture-credential',?,?)").bind(
			session.tokenHash,
			session.issuedAt,
			session.issuedAt + 3_600_000
		)
	]);

	const oldKey = 'fixture-openrouter-initial-key';
	const newKey = 'fixture-openrouter-replacement-key';
	const vaultEnv = {
		...env,
		MARKET_DATA_VAULT_KEY: vaultSecret,
		TRENDIVIS_OPENROUTER_KEY: undefined
	};
	const enabled = () =>
		env.DB.prepare("SELECT enabled FROM ai_connections WHERE provider='openrouter'").first<number>(
			'enabled'
		);
	await env.DB.prepare("UPDATE ai_connections SET enabled=0 WHERE provider='openrouter'").run();
	await saveOpenRouterApiKey(env.DB, key, oldKey, session, true);
	assert.equal(await enabled(), 1);
	const cipher = await env.DB.prepare(
		'SELECT hex(ciphertext) AS cipher FROM openrouter_credentials WHERE id=1'
	).first<string>('cipher');
	assert.ok(cipher && !cipher.toLowerCase().includes(Buffer.from(oldKey).toString('hex')));
	assert.equal(await resolveOpenRouterApiKey(env.DB, vaultEnv), oldKey);
	await saveOpenRouterApiKey(env.DB, key, newKey, session);
	assert.equal(await resolveOpenRouterApiKey(env.DB, vaultEnv), newKey);
	assert.equal(await resolveOpenRouterApiKey(env.DB, env), null);
	await env.DB.prepare('UPDATE passkey_sessions SET issued_at=0 WHERE token_hash=?')
		.bind(session.tokenHash)
		.run();
	await env.DB.prepare("UPDATE ai_connections SET enabled=0 WHERE provider='openrouter'").run();
	await assert.rejects(saveOpenRouterApiKey(env.DB, key, oldKey, session, true), {
		code: 'fresh_passkey_required'
	});
	assert.equal(await resolveOpenRouterApiKey(env.DB, vaultEnv), newKey);
	assert.equal(await enabled(), 0);
	await env.DB.prepare('UPDATE passkey_sessions SET issued_at=? WHERE token_hash=?')
		.bind(session.issuedAt, session.tokenHash)
		.run();
	await saveOpenRouterApiKey(env.DB, key, newKey, session, true);
	assert.equal(await enabled(), 1);

	const request = { ...subject, subjects: [...subject.subjects] };
	const run = await startAnalysis(vaultEnv, owner, request, {
		parent,
		force: true,
		requestKey: 'encrypted-key-run'
	});
	assert.equal(run.status, 'queued');
	await executeAnalysis(vaultEnv, run.id, async (input, init) => {
		const outgoing = new Request(input, init);
		assert.equal(outgoing.headers.get('Authorization'), 'Bearer ' + newKey);
		const payload = (await outgoing.json()) as { provider: unknown };
		assert.deepEqual(payload.provider, {
			require_parameters: true,
			max_price: { prompt: 0.25, completion: 3, request: 0 }
		});
		return Response.json({
			id: 'fixture-stored-key',
			model: 'org/fixture',
			provider: 'price-host',
			choices: [
				{
					finish_reason: 'stop',
					message: { content: JSON.stringify(selectionFromRequest(payload)) }
				}
			],
			usage: { prompt_tokens: 50, completion_tokens: 30, cost: 0.0001 }
		});
	});
	assert.equal((await findAnalysis(env.DB, owner, run.id))?.status, 'succeeded');
});

test('caches the public OpenRouter catalog and searches eligible models in pages', async () => {
	let fetches = 0;
	const fetcher: typeof fetch = async (url, init) => {
		fetches++;
		const request = new Request(url, init);
		assert.equal(request.url, 'https://openrouter.ai/api/v1/models');
		assert.equal(request.headers.has('Authorization'), false);
		const model = {
			architecture: { output_modalities: ['text'] },
			supported_parameters: ['structured_outputs']
		};
		return Response.json({
			data: [
				{ ...model, id: 'acme/alpha', name: 'Acme Alpha' },
				{ ...model, id: 'acme/beta', name: 'Acme Beta' },
				{
					...model,
					id: 'other/acme-video',
					name: 'Acme Video',
					architecture: { output_modalities: ['video'] }
				}
			]
		});
	};
	const first = await searchOpenRouterModels(
		env.DB,
		{ query: 'ACME', limit: 1, offset: 0 },
		fetcher
	);
	assert.deepEqual(first, {
		items: [{ id: 'acme/alpha', displayName: 'Acme Alpha' }],
		total: 2,
		nextOffset: 1
	});
	const next = await searchOpenRouterModels(
		env.DB,
		{ query: 'acme', limit: 1, offset: 1 },
		fetcher
	);
	assert.deepEqual(next, {
		items: [{ id: 'acme/beta', displayName: 'Acme Beta' }],
		total: 2,
		nextOffset: null
	});
	assert.equal(fetches, 1);
});
