import assert from 'node:assert/strict';
import test from 'node:test';
import { callLlm, listModels, LlmProviderError, openRouterPriceCatalog } from './providers.ts';
import { usageCost } from './costs.ts';

const schema = {
	type: 'object',
	properties: { ok: { type: 'boolean' } },
	required: ['ok'],
	additionalProperties: false
};
const base = {
	apiKey: 'test-secret',
	model: 'test-model',
	prompt: 'Use only supplied context.',
	context: { session_date: '2026-12-11', evidence: { close: 100 } },
	schema,
	maxOutputTokens: 512
};
function response(body: unknown, headers: Record<string, string> = {}, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
}
function capture(body: unknown, headers: Record<string, string> = {}) {
	let request: Request | undefined;
	const fetcher: typeof fetch = async (input, init) => {
		request = new Request(input, init);
		return response(body, headers);
	};
	return { fetcher, request: () => request };
}

test('looks up public OpenRouter route prices and converts dollars per token exactly', async () => {
	const mock = capture({
		data: {
			endpoints: [
				{
					provider_name: 'Azure',
					tag: 'azure',
					pricing: {
						prompt: '0.00000025',
						completion: '0.000002',
						input_cache_read: '0.00000003'
					}
				},
				{
					provider_name: 'Other',
					tag: 'other',
					pricing: { prompt: '0', completion: '0.00000123456789' }
				},
				{ provider_name: 'Partial', tag: 'partial', pricing: { prompt: '0.000002' } }
			]
		}
	});
	const prices = await openRouterPriceCatalog('openai/gpt-5-mini', mock.fetcher);
	assert.deepEqual(
		prices.map(({ route, provider, input, output, cacheRead }) => ({
			route,
			provider,
			input,
			output,
			cacheRead
		})),
		[
			{ provider: 'Azure', route: 'azure', input: '0.25', output: '2', cacheRead: '0.03' },
			{ provider: 'Other', route: 'other', input: '0', output: '1.23456789', cacheRead: null }
		]
	);
	assert.equal(
		mock.request()?.url,
		'https://openrouter.ai/api/v1/models/openai/gpt-5-mini/endpoints'
	);
	assert.equal(mock.request()?.method, 'GET');
	assert.equal(mock.request()?.redirect, 'manual');
	assert.equal(mock.request()?.headers.has('authorization'), false);
	await assert.rejects(
		openRouterPriceCatalog('https://example.test/model', mock.fetcher),
		TypeError
	);
});

test('does not estimate OpenAI cache writes using the ordinary input rate', async () => {
	const mock = capture({
		status: 'completed',
		usage: {
			input_tokens: 500,
			input_tokens_details: { cached_tokens: 10, cache_write_tokens: 100 },
			output_tokens: 50
		}
	});
	const result = await callLlm({ ...base, provider: 'openai' }, mock.fetcher);
	assert.equal(result.usageNormalized.inputTotal, 500);
	assert.deepEqual(usageCost('openai', result.usageNormalized, { input: '1', output: '2' }), {
		amount: null,
		basis: 'unknown'
	});
});

test('OpenAI Responses adapter uses fixed host, strict schema and does not double count reasoning', async () => {
	const mock = capture(
		{
			id: 'resp_123',
			model: 'reported-model',
			status: 'completed',
			output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }],
			usage: {
				input_tokens: 100,
				input_tokens_details: { cached_tokens: 20 },
				output_tokens: 30,
				output_tokens_details: { reasoning_tokens: 12 }
			}
		},
		{ 'x-request-id': 'req_1' }
	);
	const result = await callLlm({ ...base, provider: 'openai' }, mock.fetcher);
	assert.equal(mock.request()?.url, 'https://api.openai.com/v1/responses');
	assert.equal(mock.request()?.headers.get('authorization'), 'Bearer test-secret');
	const payload = (await mock.request()!.json()) as {
		store: boolean;
		text: { format: { type: string } };
	};
	assert.equal(payload.store, false);
	assert.equal(payload.text.format.type, 'json_schema');
	assert.deepEqual(result.usageNormalized, {
		inputTotal: 100,
		inputUncached: 80,
		cacheRead: 20,
		cacheWrite5m: null,
		cacheWrite1h: null,
		outputTotal: 30,
		reasoningTokens: 12,
		accountCostUsd: null
	});
	assert.equal(result.finishStatus, 'completed');
	assert.equal(result.rawResult, '{"ok":true}');
	assert.equal(result.requestId, 'req_1');
	assert.equal(result.reportedModel, 'reported-model');
	assert.equal(result.upstreamProvider, null);
});

test('Anthropic Messages adapter normalizes cache creation TTLs and finish reason', async () => {
	const mock = capture(
		{
			id: 'msg_1',
			model: 'claude-reported',
			stop_reason: 'max_tokens',
			content: [{ type: 'text', text: '{"ok":' }],
			usage: {
				input_tokens: 50,
				output_tokens: 25,
				cache_read_input_tokens: 8,
				cache_creation_input_tokens: 12,
				cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 5 }
			}
		},
		{ 'request-id': 'req_anthropic' }
	);
	const result = await callLlm({ ...base, provider: 'anthropic' }, mock.fetcher);
	assert.equal(mock.request()?.url, 'https://api.anthropic.com/v1/messages');
	assert.equal(mock.request()?.headers.get('x-api-key'), 'test-secret');
	assert.equal(mock.request()?.headers.get('anthropic-version'), '2023-06-01');
	assert.equal(result.finishStatus, 'incomplete');
	assert.equal(result.finishReasonRaw, 'max_tokens');
	assert.equal(result.requestId, 'req_anthropic');
	assert.deepEqual(result.usageNormalized, {
		inputTotal: 70,
		inputUncached: 50,
		cacheRead: 8,
		cacheWrite5m: 7,
		cacheWrite1h: 5,
		outputTotal: 25,
		reasoningTokens: null,
		accountCostUsd: null
	});
});

test('OpenRouter adapter pins one upstream with fallback disabled and returns reported account cost', async () => {
	const mock = capture({
		id: 'gen_1',
		model: 'org/model',
		provider: 'host-one',
		choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
		usage: {
			prompt_tokens: 100,
			prompt_tokens_details: { cached_tokens: 15 },
			completion_tokens: 40,
			completion_tokens_details: { reasoning_tokens: 20 },
			cost: 0.00125
		}
	});
	const result = await callLlm(
		{ ...base, provider: 'openrouter', upstreamProvider: 'host-one' },
		mock.fetcher
	);
	assert.equal(mock.request()?.url, 'https://openrouter.ai/api/v1/chat/completions');
	const payload = (await mock.request()!.json()) as {
		provider: { only: string[]; require_parameters: boolean; allow_fallbacks: boolean };
		response_format: { json_schema: { strict: boolean } };
	};
	assert.deepEqual(payload.provider, {
		only: ['host-one'],
		require_parameters: true,
		allow_fallbacks: false
	});
	assert.equal(payload.response_format.json_schema.strict, true);
	assert.equal(result.finishStatus, 'completed');
	assert.deepEqual(result.usageNormalized, {
		inputTotal: 100,
		inputUncached: 85,
		cacheRead: 15,
		cacheWrite5m: null,
		cacheWrite1h: null,
		outputTotal: 40,
		reasoningTokens: 20,
		accountCostUsd: '0.00125'
	});
});

test('OpenRouter refuses to send without a pinned upstream', async () => {
	let called = false;
	const fetcher: typeof fetch = async () => {
		called = true;
		return response({});
	};
	await assert.rejects(
		callLlm({ ...base, provider: 'openrouter' }, fetcher),
		/upstreamProvider is required/
	);
	assert.equal(called, false);
});

test('model lists normalize provider metadata and use fixed hosts', async () => {
	for (const [provider, url, body] of [
		[
			'openai',
			'https://api.openai.com/v1/models',
			{
				data: [{ id: 'gpt-x', name: 'GPT X', context_window: 1000 }],
				has_more: true,
				last_id: 'gpt-x'
			}
		],
		[
			'anthropic',
			'https://api.anthropic.com/v1/models',
			{
				data: [{ id: 'claude-x', display_name: 'Claude X', context_window: 2000 }],
				has_more: false
			}
		],
		[
			'openrouter',
			'https://openrouter.ai/api/v1/models',
			{
				data: [
					{
						id: 'org/x',
						name: 'X',
						context_length: 3000,
						top_provider: { max_completion_tokens: 500 }
					}
				]
			}
		]
	] as const) {
		const fetcher: typeof fetch = async (input) => {
			assert.equal(String(input), url);
			return response(body);
		};
		const page = await listModels({ provider, apiKey: 'test' }, fetcher);
		assert.equal(page.models[0]?.id, body.data[0]?.id);
	}
});

test('provider HTTP errors are categorized without exposing response content', async () => {
	const fetcher: typeof fetch = async () =>
		response({ error: { message: 'private response body' } }, {}, 429);
	await assert.rejects(callLlm({ ...base, provider: 'openai' }, fetcher), (error: unknown) => {
		assert.ok(error instanceof LlmProviderError);
		assert.equal(error.category, 'http');
		assert.equal(error.status, 429);
		assert.doesNotMatch(error.message, /private response body/);
		return true;
	});
});

test('timeout bounds are validated before network access', async () => {
	let called = false;
	const fetcher: typeof fetch = async () => {
		called = true;
		return response({});
	};
	await assert.rejects(
		callLlm({ ...base, provider: 'openai', timeoutMs: 120001 }, fetcher),
		/timeoutMs/
	);
	assert.equal(called, false);
});

test('OpenAI refusal output is not treated as a completed analysis', async () => {
	const mock = capture({
		id: 'resp_refused',
		status: 'completed',
		model: 'm',
		output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'cannot comply' }] }],
		usage: {}
	});
	const result = await callLlm({ ...base, provider: 'openai' }, mock.fetcher);
	assert.equal(result.finishStatus, 'refused');
	assert.equal(result.rawResult, null);
});
