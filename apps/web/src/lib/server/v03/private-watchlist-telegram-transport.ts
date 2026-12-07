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

export type TelegramDeliveryResult = LiveAlertDeliveryResult;

const botTokenPattern = /^([1-9][0-9]{0,15}):[A-Za-z0-9_-]{1,128}$/;
const chatIdPattern = /^-?[1-9][0-9]{0,15}$/;
const maxTelegramId = 2 ** 52 - 1;

export function isTelegramBotToken(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 145) return false;
	const match = botTokenPattern.exec(value);
	return match?.[0] === value && Number(match[1]) <= maxTelegramId;
}

export function isTelegramChatId(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length <= 17 &&
		chatIdPattern.exec(value)?.[0] === value &&
		Math.abs(Number(value)) <= maxTelegramId
	);
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

async function classifyTelegram(
	response: Response,
	chatId: number,
	signal: AbortSignal
): Promise<TelegramDeliveryResult> {
	if (!response.ok && response.status !== 429) return liveAlertRejection(response.status);
	const json = await boundedLiveAlertJson(response, signal);
	if (response.status === 429 || (json?.ok === false && json.error_code === 429)) {
		return liveAlertRateLimit(response, record(json?.parameters)?.retry_after);
	}
	if (
		json?.ok === false &&
		typeof json.error_code === 'number' &&
		Number.isSafeInteger(json.error_code)
	)
		return liveAlertRejection(json.error_code);
	const result = json?.ok === true ? record(json.result) : null;
	const messageId = result?.message_id;
	if (
		typeof messageId !== 'number' ||
		!Number.isSafeInteger(messageId) ||
		messageId <= 0 ||
		record(result?.chat)?.id !== chatId
	)
		return { kind: 'uncertain' };
	return { kind: 'delivered', messageId: String(messageId) };
}

export async function sendTelegramAlert({
	botToken,
	chatId,
	payload,
	origin,
	fetchImpl = fetch
}: {
	botToken: string;
	chatId: string;
	payload: PrivateWatchlistNotification;
	origin: string;
	fetchImpl?: typeof fetch;
}): Promise<TelegramDeliveryResult> {
	if (!isTelegramBotToken(botToken) || !isTelegramChatId(chatId) || !isLiveAlertOrigin(origin))
		return { kind: 'failed' };
	let context: ReturnType<typeof watchlistNotificationContext>;
	try {
		context = watchlistNotificationContext(payload, origin);
	} catch {
		return { kind: 'failed' };
	}
	if (!context) return { kind: 'failed' };
	const text = [
		context.title,
		...context.fields.map(({ name, value }) => `${name}: ${value}`),
		context.footer.text
	].join('\n');
	if (text.length > 4096) return { kind: 'failed' };
	const target = Number(chatId);
	const url = new URL(`https://api.telegram.org/bot${botToken}/sendMessage`);
	return postLiveAlert(
		url,
		{
			chat_id: target,
			text,
			protect_content: true,
			allow_paid_broadcast: false,
			link_preview_options: { is_disabled: true }
		},
		fetchImpl,
		(response, signal) => classifyTelegram(response, target, signal)
	);
}
