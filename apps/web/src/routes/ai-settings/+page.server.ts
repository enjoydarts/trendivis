import { error, fail } from '@sveltejs/kit';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import { loadMarketVaultKey, MarketVaultError } from '$lib/server/market-vault.ts';
import {
	isOpenRouterApiKey,
	resolveOpenRouterApiKey,
	saveOpenRouterApiKey
} from '$lib/server/ai-market/credentials.ts';
import { syncOpenRouterModels } from '$lib/server/ai-market/model-catalog.ts';
import { budgetUsdToPico } from '$lib/server/ai-market/costs.ts';
import {
	isOpenRouterMarketDataEnabled,
	setOpenRouterMarketDataEnabled
} from '$lib/server/ai-market/data-policy.ts';
import {
	LlmProviderError,
	openRouterModelId,
	openRouterPriceCatalog
} from '$lib/server/ai-market/providers.ts';
import {
	isAiTask,
	readAiSettings,
	saveBudgetPolicy,
	saveTaskSetting,
	setProviderEnabled,
	type AiEnvironment
} from '$lib/server/ai-market/settings.ts';
import type { Actions, PageServerLoad } from './$types';

function requireSettings(event: { locals: App.Locals; platform?: App.Platform }) {
	if (
		!event.locals.authOrigin ||
		!event.locals.passkeySession ||
		event.platform?.env?.INSIGHTS_MODE !== 'private'
	)
		error(403, 'Passkey sign-in required');
	const db = event.platform?.env?.DB;
	if (!db) error(503, 'AI settings storage is unavailable');
	return { db, env: event.platform.env as AiEnvironment, session: event.locals.passkeySession };
}

function requireFresh(event: { locals: App.Locals }) {
	if (
		!event.locals.passkeySession ||
		event.locals.passkeySession.issuedAt < Date.now() - PASSKEY_FRESH_MAX_AGE * 1000
	) {
		return false;
	}
	return true;
}

function value(form: FormData, name: string) {
	const result = form.get(name);
	return typeof result === 'string' ? result.trim() : '';
}

function integer(form: FormData, name: string, min: number, max: number) {
	const text = value(form, name);
	if (!/^\d+$/.test(text)) return null;
	const parsed = Number(text);
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function usd(form: FormData, name: string) {
	const amount = value(form, name);
	return amount === '' ? null : budgetUsdToPico(amount);
}

export const load: PageServerLoad = async (event) => {
	const { db, env } = requireSettings(event);
	try {
		return {
			settings: await readAiSettings(db, env),
			openRouterMarketDataEnabled: await isOpenRouterMarketDataEnabled(db),
			keyStorageReady: Boolean(await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY)),
			fresh: requireFresh(event)
		};
	} catch {
		error(503, 'AI settings storage is unavailable');
	}
};

export const actions = {
	dataSharing: async (event) => {
		const { db } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		const form = await event.request.formData().catch(() => null);
		const requested = form?.get('enabled');
		if (requested !== 'true' && requested !== 'false')
			return fail(400, { error: 'invalid_data_sharing' });
		const enabled = requested === 'true';
		try {
			await setOpenRouterMarketDataEnabled(db, enabled);
			return { saved: 'dataSharing', enabled } as const;
		} catch {
			return fail(503, { error: 'data_sharing_save_failed' });
		}
	},
	apiKey: async (event) => {
		const { db, env, session } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		const form = await event.request.formData().catch(() => new FormData());
		const apiKey = value(form, 'apiKey');
		if (form.getAll('apiKey').length !== 1 || !isOpenRouterApiKey(apiKey))
			return fail(400, { error: 'invalid_key' });
		const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
		if (!key) return fail(503, { error: 'key_storage_unavailable' });
		try {
			const activated = form.get('activate') === 'true';
			await saveOpenRouterApiKey(db, key, apiKey, session, activated);
			return { saved: 'apiKey', activated } as const;
		} catch (cause) {
			if (cause instanceof MarketVaultError && cause.code === 'fresh_passkey_required')
				return fail(403, { error: 'fresh_passkey_required' });
			return fail(503, { error: 'storage_unavailable' });
		}
	},
	priceCatalog: async (event) => {
		requireSettings(event);
		const form = await event.request.formData().catch(() => null);
		const catalogModel = form ? value(form, 'catalogModel') : '';
		if (!openRouterModelId.test(catalogModel))
			return fail(400, {
				error: 'invalid_catalog_model',
				catalogModel: catalogModel.slice(0, 181)
			});
		try {
			const catalogRows = (await openRouterPriceCatalog(catalogModel)).slice(0, 50);
			return { saved: 'priceCatalog', catalogModel, catalogRows } as const;
		} catch {
			return fail(502, { error: 'price_catalog_unavailable', catalogModel });
		}
	},
	provider: async (event) => {
		const { db, env } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		const form = await event.request.formData().catch(() => null);
		const provider = 'openrouter';
		const requested = form?.get('enabled');
		if (requested !== 'true' && requested !== 'false')
			return fail(400, { error: 'invalid_provider' });
		const enabled = requested === 'true';
		if (enabled && !(await resolveOpenRouterApiKey(db, env)))
			return fail(400, { error: 'key_missing' });
		try {
			await setProviderEnabled(db, provider, enabled);
			return { saved: 'provider', provider } as const;
		} catch {
			return fail(503, { error: 'storage_unavailable' });
		}
	},
	sync: async (event) => {
		const { db } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		try {
			const count = await syncOpenRouterModels(db);
			return { saved: 'sync', provider: 'openrouter', count } as const;
		} catch {
			return fail(502, { error: 'sync_failed' });
		}
	},
	task: async (event) => {
		const { db } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		const form = await event.request.formData().catch(() => new FormData());
		const task = form.get('task');
		const model = value(form, 'model');
		const maxOutputTokens = integer(form, 'maxOutputTokens', 1, 8192);
		if (!isAiTask(task) || !openRouterModelId.test(model) || maxOutputTokens === null)
			return fail(400, { error: 'invalid_task_settings' });
		try {
			await saveTaskSetting(db, {
				task,
				model,
				maxOutputTokens,
				enabled: form.get('enabled') === 'true'
			});
			return { saved: 'task', task } as const;
		} catch (cause) {
			if (
				cause instanceof Error &&
				(cause.message === 'model_price_unavailable' || cause.message === 'model_not_enabled')
			)
				return fail(400, { error: cause.message });
			if (cause instanceof LlmProviderError)
				return fail(502, { error: 'price_catalog_unavailable' });
			return fail(503, { error: 'storage_unavailable' });
		}
	},
	budget: async (event) => {
		const { db } = requireSettings(event);
		if (!requireFresh(event)) return fail(403, { error: 'fresh_passkey_required' });
		const form = await event.request.formData().catch(() => null);
		const input = form ?? new FormData();
		const dailyPico = usd(input, 'dailyUsd');
		const monthlyPico = usd(input, 'monthlyUsd');
		const perRunPico = usd(input, 'perRunUsd');
		const dailyCalls = integer(input, 'dailyCalls', 1, 100000);
		const concurrentCalls = integer(input, 'concurrentCalls', 1, 1000);
		if (
			[dailyPico, monthlyPico, perRunPico].some((amount) => amount === null || amount <= 0) ||
			dailyCalls === null ||
			concurrentCalls === null
		) {
			return fail(400, { error: 'invalid_budget' });
		}
		try {
			await saveBudgetPolicy(db, {
				dailyPico: dailyPico!,
				monthlyPico: monthlyPico!,
				perRunPico: perRunPico!,
				dailyCalls,
				concurrentCalls
			});
			return { saved: 'budget' } as const;
		} catch {
			return fail(503, { error: 'budget_save_failed' });
		}
	}
} satisfies Actions;
