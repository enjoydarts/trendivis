import type { LlmProvider } from './providers.ts';
import { quoteOpenRouterModel, saveOpenRouterModelPrice } from './model-prices.ts';
import { usdToPico, type PriceRates } from './costs.ts';
import { resolveOpenRouterApiKey, type OpenRouterKeyBindings } from './credentials.ts';

export const AI_PROVIDERS = ['openrouter'] as const satisfies readonly LlmProvider[];
export const AI_TASKS = [
	'market',
	'index',
	'sector',
	'instrument',
	'comparison',
	'historical'
] as const;
export type AiTask = (typeof AI_TASKS)[number];

export type AiEnvironment = OpenRouterKeyBindings;

export function parsePriceRates(input: unknown): PriceRates | null {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
	const row = input as Record<string, unknown>;
	const keys = [
		'input',
		'output',
		'cacheRead',
		'cacheWrite5m',
		'cacheWrite1h',
		'routeCacheWrite',
		'routeReasoning'
	] as const;
	if (Object.keys(row).some((key) => !keys.includes(key as (typeof keys)[number]))) return null;
	if (typeof row.input !== 'string' || typeof row.output !== 'string') return null;
	const rates: Record<string, string> = {};
	for (const key of keys) {
		const value = row[key];
		if (value === undefined) continue;
		if (typeof value !== 'string' || usdToPico(value) === null) return null;
		rates[key] = value;
	}
	return rates as PriceRates;
}

export async function initializeAiSettings(db: D1Database, now = new Date().toISOString()) {
	await db.batch(
		AI_PROVIDERS.map((provider) =>
			db
				.prepare('INSERT OR IGNORE INTO ai_connections (provider, enabled) VALUES (?1, 0)')
				.bind(provider)
		)
	);
	const existing = await db
		.prepare('SELECT id FROM ai_budget_policy WHERE id = 1')
		.first<{ id: number }>();
	return { initializedAt: now, hasBudget: existing !== null };
}

type ProviderRow = { provider: LlmProvider; enabled: number; synced_at: string | null };
type TaskRow = {
	task: AiTask;
	provider: LlmProvider;
	model: string;
	model_display_name: string | null;
	max_output_tokens: number;
	enabled: number;
	updated_at: string;
};
type PriceRow = {
	id: string;
	provider: LlmProvider;
	model: string;
	verified_at: string;
	source_url: string;
	rates_json: string;
	upstream_provider: string | null;
};
type BudgetRow = {
	daily_pico: number;
	monthly_pico: number;
	per_run_pico: number;
	daily_calls: number;
	concurrent_calls: number;
};

export async function readAiSettings(db: D1Database, env: AiEnvironment) {
	await initializeAiSettings(db);
	const [connections, tasks, prices, budget] = await Promise.all([
		db
			.prepare(
				"SELECT provider, enabled, synced_at FROM ai_connections WHERE provider='openrouter'"
			)
			.all<ProviderRow>(),
		db
			.prepare(
				`SELECT t.task,t.provider,t.model,m.display_name AS model_display_name,t.max_output_tokens,t.enabled,t.updated_at
				 FROM ai_task_settings t LEFT JOIN ai_models m ON m.provider=t.provider AND m.model=t.model
				 WHERE t.provider='openrouter' ORDER BY t.task`
			)
			.all<TaskRow>(),
		db
			.prepare(
				"SELECT id, provider, model, verified_at, source_url, rates_json, upstream_provider FROM ai_price_versions WHERE provider='openrouter' AND upstream_provider='auto' ORDER BY verified_at DESC, model LIMIT 100"
			)
			.all<PriceRow>(),
		db
			.prepare(
				'SELECT daily_pico, monthly_pico, per_run_pico, daily_calls, concurrent_calls FROM ai_budget_policy WHERE id = 1'
			)
			.first<BudgetRow>()
	]);
	const configured = (await resolveOpenRouterApiKey(db, env)) !== null;
	return {
		providers: AI_PROVIDERS.map((provider) => {
			const row = connections.results.find((item) => item.provider === provider);
			return {
				provider,
				enabled: row?.enabled === 1,
				configured,
				syncedAt: row?.synced_at ?? null
			};
		}),
		tasks: AI_TASKS.map((task) => {
			const row = tasks.results.find((item) => item.task === task);
			return row
				? {
						task,
						provider: row.provider,
						model: row.model,
						modelDisplayName: row.model_display_name,
						maxOutputTokens: row.max_output_tokens,
						enabled: row.enabled === 1,
						updatedAt: row.updated_at
					}
				: {
						task,
						provider: null,
						model: null,
						modelDisplayName: null,
						maxOutputTokens: 4096,
						enabled: false,
						updatedAt: null
					};
		}),
		prices: prices.results.map((price) => ({ ...price, rates: safeJson(price.rates_json) })),
		budget: budget
			? {
					dailyPico: budget.daily_pico,
					monthlyPico: budget.monthly_pico,
					perRunPico: budget.per_run_pico,
					dailyCalls: budget.daily_calls,
					concurrentCalls: budget.concurrent_calls
				}
			: null
	};
}

function safeJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

export async function setProviderEnabled(db: D1Database, provider: LlmProvider, enabled: boolean) {
	await db
		.prepare(
			'INSERT INTO ai_connections (provider, enabled) VALUES (?1, ?2) ON CONFLICT(provider) DO UPDATE SET enabled = excluded.enabled'
		)
		.bind(provider, Number(enabled))
		.run();
}

export async function saveTaskSetting(
	db: D1Database,
	input: {
		task: AiTask;
		model: string;
		maxOutputTokens: number;
		enabled: boolean;
	},
	fetcher?: typeof fetch
) {
	if (
		!Number.isSafeInteger(input.maxOutputTokens) ||
		input.maxOutputTokens < 1 ||
		input.maxOutputTokens > 8192
	)
		throw new Error('invalid_max_output');
	const match = await db
		.prepare(
			`SELECT 1 AS ok FROM ai_models m JOIN ai_connections c ON c.provider = m.provider
		 WHERE m.provider = ?1 AND m.model = ?2 AND m.available = 1
		   AND (?3=0 OR c.enabled=1) LIMIT 1`
		)
		.bind('openrouter', input.model, Number(input.enabled))
		.first<{ ok: number }>();
	if (!match) throw new Error('model_not_enabled');
	const changes: D1PreparedStatement[] = [];
	const now = new Date().toISOString();
	if (input.enabled) {
		const rates = await quoteOpenRouterModel(input.model, fetcher);
		changes.push(saveOpenRouterModelPrice(db, input.model, rates));
	}
	changes.push(
		db
			.prepare(
				`INSERT INTO ai_task_settings (task, provider, model, max_output_tokens, enabled, updated_at, upstream_provider)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
		 ON CONFLICT(task) DO UPDATE SET provider = excluded.provider, model = excluded.model,
		 max_output_tokens = excluded.max_output_tokens, enabled = excluded.enabled, updated_at = excluded.updated_at,
		 upstream_provider = excluded.upstream_provider`
			)
			.bind(
				input.task,
				'openrouter',
				input.model,
				input.maxOutputTokens,
				Number(input.enabled),
				now,
				'auto'
			)
	);
	await db.batch(changes);
}

export async function saveBudgetPolicy(
	db: D1Database,
	input: {
		dailyPico: number;
		monthlyPico: number;
		perRunPico: number;
		dailyCalls: number;
		concurrentCalls: number;
	}
) {
	for (const value of Object.values(input))
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid_budget');
	await db
		.prepare(
			`INSERT INTO ai_budget_policy (id, daily_pico, monthly_pico, per_run_pico, daily_calls, concurrent_calls)
		 VALUES (1, ?1, ?2, ?3, ?4, ?5)
		 ON CONFLICT(id) DO UPDATE SET daily_pico = excluded.daily_pico, monthly_pico = excluded.monthly_pico,
		 per_run_pico = excluded.per_run_pico, daily_calls = excluded.daily_calls, concurrent_calls = excluded.concurrent_calls`
		)
		.bind(
			input.dailyPico,
			input.monthlyPico,
			input.perRunPico,
			input.dailyCalls,
			input.concurrentCalls
		)
		.run();
}

export function isAiTask(value: unknown): value is AiTask {
	return AI_TASKS.includes(value as AiTask);
}
