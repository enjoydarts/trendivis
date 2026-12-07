import {
	watchlistNotificationContext,
	type PrivateWatchlistNotification
} from './private-watchlist-digest-envelope.ts';
import {
	boundedLiveAlertJson,
	isLiveAlertOrigin,
	liveAlertRateLimit,
	liveAlertRejection,
	postLiveAlert,
	type LiveAlertDeliveryResult
} from './private-watchlist-live-transport.ts';

export { isLiveAlertOrigin as isDiscordAlertOrigin };
export type DiscordDeliveryResult = LiveAlertDeliveryResult;

const webhook =
	/^https:\/\/discord\.com\/api\/(?:v10\/)?webhooks\/([1-9][0-9]{16,19})\/[A-Za-z0-9_-]{1,200}$/;
const snowflake = /^[1-9][0-9]{16,19}$/;
const maxSnowflake = 18_446_744_073_709_551_615n;
function isSnowflake(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		snowflake.exec(value)?.[0] === value &&
		BigInt(value) <= maxSnowflake
	);
}

export function isDiscordWebhookUrl(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 280) return false;
	const match = webhook.exec(value);
	return match?.[0] === value && isSnowflake(match[1]);
}

async function classifyDiscord(
	response: Response,
	signal: AbortSignal
): Promise<DiscordDeliveryResult> {
	if (response.ok) {
		const json = await boundedLiveAlertJson(response, signal);
		return isSnowflake(json?.id)
			? { kind: 'delivered', messageId: json.id }
			: { kind: 'uncertain' };
	}
	if (response.status === 429) {
		const json = await boundedLiveAlertJson(response, signal);
		return liveAlertRateLimit(response, json?.retry_after);
	}
	return liveAlertRejection(response.status);
}

export async function sendDiscordAlert({
	webhookUrl,
	payload,
	origin,
	fetchImpl = fetch
}: {
	webhookUrl: string;
	payload: PrivateWatchlistNotification;
	origin: string;
	fetchImpl?: typeof fetch;
}): Promise<DiscordDeliveryResult> {
	if (!isDiscordWebhookUrl(webhookUrl) || !isLiveAlertOrigin(origin)) return { kind: 'failed' };
	let embed: ReturnType<typeof watchlistNotificationContext>;
	try {
		embed = watchlistNotificationContext(payload, origin);
	} catch {
		return { kind: 'failed' };
	}
	if (!embed) return { kind: 'failed' };
	const url = new URL(webhookUrl);
	url.searchParams.set('wait', 'true');
	return postLiveAlert(
		url,
		{ allowed_mentions: { parse: [] }, embeds: [embed] },
		fetchImpl,
		classifyDiscord
	);
}
