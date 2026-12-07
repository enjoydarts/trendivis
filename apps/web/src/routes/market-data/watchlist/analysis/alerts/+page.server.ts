import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { loadMarketVaultKey } from '$lib/server/market-vault.ts';
import { PASSKEY_FRESH_MAX_AGE } from '$lib/server/passkeys.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { PRIVATE_ALERT_DAILY_LIMIT_MAX } from '$lib/server/v03/private-watchlist-alert-store.ts';
import { PrivateWatchlistAlerts } from '$lib/server/v03/private-watchlist-alerts.ts';
import {
	DiscordAlertConfiguration,
	DiscordAlertConfigurationError
} from '$lib/server/v03/private-watchlist-discord-configuration.ts';
import { PrivateWatchlistDiscordAlerts } from '$lib/server/v03/private-watchlist-discord-alerts.ts';
import {
	EmailAlertConfiguration,
	EmailAlertConfigurationError
} from '$lib/server/v03/private-watchlist-email-configuration.ts';
import { PrivateWatchlistEmailAlerts } from '$lib/server/v03/private-watchlist-email-alerts.ts';
import { isWatchlistEmailBinding } from '$lib/server/v03/private-watchlist-email-transport.ts';
import {
	TelegramAlertConfiguration,
	TelegramAlertConfigurationError
} from '$lib/server/v03/private-watchlist-telegram-configuration.ts';
import { PrivateWatchlistTelegramAlerts } from '$lib/server/v03/private-watchlist-telegram-alerts.ts';
import { isLiveAlertOrigin } from '$lib/server/v03/private-watchlist-live-transport.ts';
import {
	WebhookAlertConfiguration,
	WebhookAlertConfigurationError
} from '$lib/server/v03/private-watchlist-webhook-configuration.ts';
import { PrivateWatchlistWebhookAlerts } from '$lib/server/v03/private-watchlist-webhook-alerts.ts';
import { isWatchlistWebhookBinding } from '$lib/server/v03/private-watchlist-webhook-transport.ts';
import { isWatchlistWebhookTarget } from '$lib/server/v03/private-watchlist-webhook-wire.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

function ownerMutation(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const { env } = requireMarketData(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
		error(403, 'Request origin does not match');
	}
	const session = event.locals.passkeySession;
	if (!session) error(403, 'Passkey sign-in required');
	return { env, session };
}

function alertsForAction(event: Pick<RequestEvent, 'locals' | 'platform' | 'request'>) {
	const { env } = ownerMutation(event);
	return new PrivateWatchlistAlerts(env.DB, env.HISTORY);
}

function deliveryOrigin(origin: URL | null) {
	return origin && isLiveAlertOrigin(origin.origin) ? origin : null;
}

function freshPasskey(event: Pick<RequestEvent, 'locals'>) {
	const session = event.locals.passkeySession;
	return session !== null && Date.now() - session.issuedAt < PASSKEY_FRESH_MAX_AGE * 1000;
}

function settingsFailure(cause: unknown) {
	if (
		cause instanceof DiscordAlertConfigurationError ||
		cause instanceof TelegramAlertConfigurationError ||
		cause instanceof EmailAlertConfigurationError ||
		cause instanceof WebhookAlertConfigurationError
	) {
		switch (cause.code) {
			case 'fresh_passkey_required':
				return { status: 401, code: 'fresh_passkey_required' } as const;
			case 'stale_destination':
				return { status: 409, code: 'stale_destination' } as const;
			case 'discord_webhook_invalid':
			case 'telegram_destination_invalid':
			case 'email_destination_invalid':
			case 'webhook_destination_invalid':
				return { status: 400, code: 'destination_invalid' } as const;
			case 'discord_policy_invalid':
			case 'telegram_policy_invalid':
			case 'email_policy_invalid':
			case 'webhook_policy_invalid':
				return { status: 400, code: 'policy_invalid' } as const;
		}
	}
	return { status: 503, code: 'vault_unavailable' } as const;
}

function discordSettingsFailure(cause: unknown) {
	const { status, code } = settingsFailure(cause);
	return fail(status, { discordSettingsError: code });
}

function telegramSettingsFailure(cause: unknown) {
	const { status, code } = settingsFailure(cause);
	return fail(status, { telegramSettingsError: code });
}

function emailSettingsFailure(cause: unknown) {
	const { status, code } = settingsFailure(cause);
	return fail(status, { emailSettingsError: code });
}

function webhookSettingsFailure(cause: unknown) {
	const { status, code } = settingsFailure(cause);
	return fail(status, { webhookSettingsError: code });
}

type WebhookEnv = Cloudflare.Env & {
	WATCHLIST_WEBHOOK_RECEIVER?: Fetcher;
	WATCHLIST_WEBHOOK_TARGET?: string;
};

function webhookReceiver(env: WebhookEnv) {
	const { WATCHLIST_WEBHOOK_RECEIVER: binding, WATCHLIST_WEBHOOK_TARGET: target } = env;
	return {
		binding: isWatchlistWebhookBinding(binding) ? binding : undefined,
		target: isWatchlistWebhookTarget(target) ? target : undefined
	};
}

function emailBinding(env: Cloudflare.Env) {
	const binding = (env as Cloudflare.Env & { WATCHLIST_EMAIL?: SendEmail }).WATCHLIST_EMAIL;
	return isWatchlistEmailBinding(binding) ? binding : undefined;
}

async function deliveryPolicy(request: Request) {
	const form = await request.formData().catch(() => null);
	if (!form) return null;
	const enabled = form.getAll('enabled');
	const sharing = form.getAll('sharingAllowed');
	const limits = form.getAll('dailyLimit');
	const [dailyLimit] = limits;
	const generations = form.getAll('credentialVersion');
	const [generation] = generations;
	if (
		[enabled, sharing].some(
			(values) => values.length > 1 || (values.length === 1 && values[0] !== 'true')
		) ||
		limits.length !== 1 ||
		typeof dailyLimit !== 'string' ||
		!/^[1-9][0-9]?$/.test(dailyLimit) ||
		Number(dailyLimit) > PRIVATE_ALERT_DAILY_LIMIT_MAX ||
		generations.length !== 1 ||
		typeof generation !== 'string' ||
		/^(?:0|[1-9][0-9]{0,15})$/.exec(generation)?.[0] !== generation ||
		!Number.isSafeInteger(Number(generation))
	)
		return null;
	return {
		policy: {
			enabled: enabled.length === 1,
			sharingAllowed: sharing.length === 1,
			dailyLimit: Number(dailyLimit)
		},
		credentialVersion: Number(generation)
	};
}

async function mockOverview(alerts: PrivateWatchlistAlerts, cursor: string | null) {
	try {
		return { journal: await alerts.overview(cursor), loadError: null };
	} catch (cause) {
		const loadError =
			cause instanceof AnalysisRequestError && cause.code === 'alert_cursor'
				? ('invalid_cursor' as const)
				: ('unavailable' as const);
		return { journal: null, loadError };
	}
}

async function deliveryOverview<T>(
	alerts: { overview(cursor?: string | null): Promise<T> },
	cursors: string[]
) {
	try {
		if (cursors.length > 1)
			throw new AnalysisRequestError(400, 'alert_cursor', 'Invalid delivery history cursor');
		return { journal: await alerts.overview(cursors[0]), error: null };
	} catch (cause) {
		if (cause instanceof AnalysisRequestError && cause.status === 400) {
			const latest = await alerts.overview().catch(() => null);
			return { journal: latest, error: 'invalid_cursor' as const };
		}
		return { journal: null, error: 'unavailable' as const };
	}
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const cursor = event.url.searchParams.get('cursor');
	const discordCursors = event.url.searchParams.getAll('discordCursor');
	const telegramCursors = event.url.searchParams.getAll('telegramCursor');
	const emailCursors = event.url.searchParams.getAll('emailCursor');
	const webhookCursors = event.url.searchParams.getAll('webhookCursor');
	const binding = emailBinding(env);
	const receiver = webhookReceiver(env);
	const origin = deliveryOrigin(event.locals.authOrigin);
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	const [mock, discord, telegram, email, webhook] = await Promise.all([
		mockOverview(new PrivateWatchlistAlerts(env.DB, env.HISTORY), cursor),
		deliveryOverview(
			new PrivateWatchlistDiscordAlerts(env.DB, env.HISTORY, { key, origin }),
			discordCursors
		),
		deliveryOverview(
			new PrivateWatchlistTelegramAlerts(env.DB, env.HISTORY, { key, origin }),
			telegramCursors
		),
		deliveryOverview(
			new PrivateWatchlistEmailAlerts(env.DB, env.HISTORY, { key, origin, binding }),
			emailCursors
		),
		deliveryOverview(
			new PrivateWatchlistWebhookAlerts(env.DB, env.HISTORY, { key, origin, ...receiver }),
			webhookCursors
		)
	]);
	return {
		...mock,
		cursor,
		discord: discord.journal,
		discordLoadError: discord.error,
		discordCursor: discordCursors[0] ?? null,
		telegram: telegram.journal,
		telegramLoadError: telegram.error,
		telegramCursor: telegramCursors[0] ?? null,
		email: email.journal,
		emailLoadError: email.error,
		emailCursor: emailCursors[0] ?? null,
		emailBindingReady: binding !== undefined,
		webhook: webhook.journal,
		webhookLoadError: webhook.error,
		webhookCursor: webhookCursors[0] ?? null,
		webhookReceiverReady: receiver.binding !== undefined && receiver.target !== undefined,
		webhookOperatorTarget: receiver.target ?? null,
		deliveryVaultReady: key !== null,
		deliveryHttpsReady: origin !== null,
		deliveryFresh: freshPasskey(event),
		maximumDailyLimit: PRIVATE_ALERT_DAILY_LIMIT_MAX
	};
};

export const actions = {
	settings: async (event) => {
		const alerts = alertsForAction(event);
		const form = await event.request.formData().catch(() => null);
		const enabled = form?.getAll('enabled') ?? [];
		const limits = form?.getAll('dailyLimit') ?? [];
		const [limit] = limits;
		if (
			!form ||
			enabled.length > 1 ||
			(enabled.length === 1 && enabled[0] !== 'true') ||
			limits.length > 1 ||
			(limit !== undefined &&
				(typeof limit !== 'string' ||
					!/^[1-9][0-9]?$/.test(limit) ||
					Number(limit) > PRIVATE_ALERT_DAILY_LIMIT_MAX))
		) {
			return fail(400, { settingsError: 'invalid_settings' } as const);
		}
		try {
			await alerts.setEnabled(
				enabled.length === 1,
				limit === undefined ? undefined : Number(limit)
			);
			return { settingsNotice: 'saved' } as const;
		} catch (cause) {
			return cause instanceof AnalysisRequestError && cause.code === 'alert_settings'
				? fail(cause.status, { settingsError: 'invalid_settings' } as const)
				: fail(503, { settingsError: 'unavailable' } as const);
		}
	},
	advance: async (event) => {
		const alerts = alertsForAction(event);
		try {
			return { journalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { journalError: 'unavailable' } as const);
		}
	},
	discordSave: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { discordSettingsError: 'fresh_passkey_required' } as const);
		const form = await event.request.formData().catch(() => null);
		const webhooks = form?.getAll('webhookUrl') ?? [];
		const [value] = webhooks;
		if (webhooks.length !== 1 || typeof value !== 'string' || value.length > 512)
			return fail(400, { discordSettingsError: 'destination_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new DiscordAlertConfiguration(env.DB, key).saveWebhook(value, session);
			return { discordSettingsNotice: 'destination_saved' } as const;
		} catch (cause) {
			return discordSettingsFailure(cause);
		}
	},
	discordRemove: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { discordSettingsError: 'fresh_passkey_required' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new DiscordAlertConfiguration(env.DB, key).removeWebhook(session);
			return { discordSettingsNotice: 'destination_removed' } as const;
		} catch (cause) {
			return discordSettingsFailure(cause);
		}
	},
	discordPolicy: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { discordSettingsError: 'fresh_passkey_required' } as const);
		const settings = await deliveryPolicy(event.request);
		if (!settings) return fail(400, { discordSettingsError: 'policy_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new DiscordAlertConfiguration(env.DB, key).configure(
				settings.policy,
				session,
				settings.credentialVersion
			);
			return { discordSettingsNotice: 'policy_saved' } as const;
		} catch (cause) {
			return discordSettingsFailure(cause);
		}
	},
	discordAdvance: async (event) => {
		const { env } = ownerMutation(event);
		const origin = deliveryOrigin(event.locals.authOrigin);
		if (!origin) return fail(409, { discordJournalError: 'delivery_unavailable' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			const alerts = new PrivateWatchlistDiscordAlerts(env.DB, env.HISTORY, { key, origin });
			if (!(await alerts.overview()).canAdvance)
				return fail(409, { discordJournalError: 'delivery_unavailable' } as const);
			return { discordJournalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { discordJournalError: 'unavailable' } as const);
		}
	},
	telegramSave: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { telegramSettingsError: 'fresh_passkey_required' } as const);
		const form = await event.request.formData().catch(() => null);
		const tokens = form?.getAll('botToken') ?? [];
		const destinations = form?.getAll('chatId') ?? [];
		const [botToken] = tokens;
		const [chatId] = destinations;
		if (
			tokens.length !== 1 ||
			destinations.length !== 1 ||
			typeof botToken !== 'string' ||
			typeof chatId !== 'string'
		)
			return fail(400, { telegramSettingsError: 'destination_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new TelegramAlertConfiguration(env.DB, key).saveDestination(
				{ botToken, chatId },
				session
			);
			return { telegramSettingsNotice: 'destination_saved' } as const;
		} catch (cause) {
			return telegramSettingsFailure(cause);
		}
	},
	telegramRemove: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { telegramSettingsError: 'fresh_passkey_required' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new TelegramAlertConfiguration(env.DB, key).removeDestination(session);
			return { telegramSettingsNotice: 'destination_removed' } as const;
		} catch (cause) {
			return telegramSettingsFailure(cause);
		}
	},
	telegramPolicy: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { telegramSettingsError: 'fresh_passkey_required' } as const);
		const settings = await deliveryPolicy(event.request);
		if (!settings) return fail(400, { telegramSettingsError: 'policy_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new TelegramAlertConfiguration(env.DB, key).configure(
				settings.policy,
				session,
				settings.credentialVersion
			);
			return { telegramSettingsNotice: 'policy_saved' } as const;
		} catch (cause) {
			return telegramSettingsFailure(cause);
		}
	},
	telegramAdvance: async (event) => {
		const { env } = ownerMutation(event);
		const origin = deliveryOrigin(event.locals.authOrigin);
		if (!origin) return fail(409, { telegramJournalError: 'delivery_unavailable' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			const alerts = new PrivateWatchlistTelegramAlerts(env.DB, env.HISTORY, { key, origin });
			if (!(await alerts.overview()).canAdvance)
				return fail(409, { telegramJournalError: 'delivery_unavailable' } as const);
			return { telegramJournalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { telegramJournalError: 'unavailable' } as const);
		}
	},
	emailSave: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { emailSettingsError: 'fresh_passkey_required' } as const);
		const form = await event.request.formData().catch(() => null);
		const senders = form?.getAll('from') ?? [];
		const recipients = form?.getAll('to') ?? [];
		const [from] = senders;
		const [to] = recipients;
		if (
			senders.length !== 1 ||
			recipients.length !== 1 ||
			typeof from !== 'string' ||
			typeof to !== 'string'
		)
			return fail(400, { emailSettingsError: 'destination_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new EmailAlertConfiguration(env.DB, key).saveDestination({ from, to }, session);
			return { emailSettingsNotice: 'destination_saved' } as const;
		} catch (cause) {
			return emailSettingsFailure(cause);
		}
	},
	emailRemove: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { emailSettingsError: 'fresh_passkey_required' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new EmailAlertConfiguration(env.DB, key).removeDestination(session);
			return { emailSettingsNotice: 'destination_removed' } as const;
		} catch (cause) {
			return emailSettingsFailure(cause);
		}
	},
	emailPolicy: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { emailSettingsError: 'fresh_passkey_required' } as const);
		const settings = await deliveryPolicy(event.request);
		if (!settings) return fail(400, { emailSettingsError: 'policy_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new EmailAlertConfiguration(env.DB, key).configure(
				settings.policy,
				session,
				settings.credentialVersion
			);
			return { emailSettingsNotice: 'policy_saved' } as const;
		} catch (cause) {
			return emailSettingsFailure(cause);
		}
	},
	emailAdvance: async (event) => {
		const { env } = ownerMutation(event);
		const origin = deliveryOrigin(event.locals.authOrigin);
		const binding = emailBinding(env);
		if (!origin || !binding)
			return fail(409, { emailJournalError: 'delivery_unavailable' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			const alerts = new PrivateWatchlistEmailAlerts(env.DB, env.HISTORY, { key, origin, binding });
			if (!(await alerts.overview()).canAdvance)
				return fail(409, { emailJournalError: 'delivery_unavailable' } as const);
			return { emailJournalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { emailJournalError: 'unavailable' } as const);
		}
	},
	webhookSave: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { webhookSettingsError: 'fresh_passkey_required' } as const);
		const form = await event.request.formData().catch(() => null);
		const targets = form?.getAll('target') ?? [];
		const secrets = form?.getAll('secret') ?? [];
		const [target] = targets;
		const [secret] = secrets;
		const operatorTarget = (env as WebhookEnv).WATCHLIST_WEBHOOK_TARGET;
		if (
			targets.length !== 1 ||
			secrets.length !== 1 ||
			!isWatchlistWebhookTarget(target) ||
			typeof secret !== 'string' ||
			(operatorTarget !== undefined && target !== operatorTarget)
		)
			return fail(400, { webhookSettingsError: 'destination_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new WebhookAlertConfiguration(env.DB, key).saveDestination({ target, secret }, session);
			return { webhookSettingsNotice: 'destination_saved' } as const;
		} catch (cause) {
			return webhookSettingsFailure(cause);
		}
	},
	webhookRemove: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { webhookSettingsError: 'fresh_passkey_required' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new WebhookAlertConfiguration(env.DB, key).removeDestination(session);
			return { webhookSettingsNotice: 'destination_removed' } as const;
		} catch (cause) {
			return webhookSettingsFailure(cause);
		}
	},
	webhookPolicy: async (event) => {
		const { env, session } = ownerMutation(event);
		if (!freshPasskey(event))
			return fail(401, { webhookSettingsError: 'fresh_passkey_required' } as const);
		const settings = await deliveryPolicy(event.request);
		if (!settings) return fail(400, { webhookSettingsError: 'policy_invalid' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			await new WebhookAlertConfiguration(env.DB, key).configure(
				settings.policy,
				session,
				settings.credentialVersion
			);
			return { webhookSettingsNotice: 'policy_saved' } as const;
		} catch (cause) {
			return webhookSettingsFailure(cause);
		}
	},
	webhookAdvance: async (event) => {
		const { env } = ownerMutation(event);
		const origin = deliveryOrigin(event.locals.authOrigin);
		const receiver = webhookReceiver(env);
		if (!origin || !receiver.binding || !receiver.target)
			return fail(409, { webhookJournalError: 'delivery_unavailable' } as const);
		try {
			const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
			const alerts = new PrivateWatchlistWebhookAlerts(env.DB, env.HISTORY, {
				key,
				origin,
				...receiver
			});
			if (!(await alerts.overview()).canAdvance)
				return fail(409, { webhookJournalError: 'delivery_unavailable' } as const);
			return { webhookJournalNotice: (await alerts.advance()) ? 'advanced' : 'idle' } as const;
		} catch {
			return fail(503, { webhookJournalError: 'unavailable' } as const);
		}
	}
} satisfies Actions;
