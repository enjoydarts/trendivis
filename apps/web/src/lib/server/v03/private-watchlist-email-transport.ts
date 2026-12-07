import { sha256 } from './artifacts.ts';
import {
	watchlistNotificationContext,
	type PrivateWatchlistNotification
} from './private-watchlist-digest-envelope.ts';
import {
	isLiveAlertOrigin,
	type LiveAlertDeliveryResult
} from './private-watchlist-live-transport.ts';

export type WatchlistEmailBinding = Pick<SendEmail, 'send'>;
export type EmailDeliveryResult = LiveAlertDeliveryResult;

const dotAtom = /^[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const hostnameLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const acceptanceId = /^<([^<>\s@]+)@([^<>\s@]+)>$/;
const timeoutMs = 8_000;
const encoder = new TextEncoder();

export function isWatchlistEmailMailbox(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 254) return false;
	const separator = value.lastIndexOf('@');
	if (separator < 1 || separator > 64) return false;
	const local = value.slice(0, separator);
	const labels = value.slice(separator + 1).split('.');
	return (
		dotAtom.exec(local)?.[0] === local &&
		labels.length >= 2 &&
		labels.every((label) => hostnameLabel.exec(label)?.[0] === label)
	);
}

export function isWatchlistEmailBinding(value: unknown): value is WatchlistEmailBinding {
	return (
		!!value && typeof value === 'object' && 'send' in value && typeof value.send === 'function'
	);
}

function classifyError(error: unknown): EmailDeliveryResult {
	const code = error instanceof Error && 'code' in error ? error.code : undefined;
	switch (code) {
		case 'E_RATE_LIMIT_EXCEEDED':
			return { kind: 'limited', retryAfterMs: 60_000 };
		case 'E_EMAIL_SENDING_NOT_READY':
			return { kind: 'limited', retryAfterMs: 900_000 };
		case 'E_DAILY_LIMIT_EXCEEDED':
			return { kind: 'limited', retryAfterMs: 86_400_000 };
		case 'E_VALIDATION_ERROR':
		case 'E_FIELD_MISSING':
		case 'E_TOO_MANY_RECIPIENTS':
		case 'E_TOO_MANY_ATTACHMENTS':
		case 'E_SENDER_NOT_VERIFIED':
		case 'E_SENDER_DOMAIN_NOT_AVAILABLE':
		case 'E_SENDER_DOMAIN_NOT_CONFIGURED':
		case 'E_RECIPIENT_NOT_ALLOWED':
		case 'E_RECIPIENT_PLAN_RESTRICTED':
		case 'E_RECIPIENT_SUPPRESSED':
		case 'E_ACCOUNT_SUSPENDED':
		case 'E_CONTENT_TOO_LARGE':
		case 'E_HEADER_NOT_ALLOWED':
		case 'E_HEADER_USE_API_FIELD':
		case 'E_HEADER_VALUE_INVALID':
		case 'E_HEADER_VALUE_TOO_LONG':
		case 'E_HEADER_NAME_INVALID':
		case 'E_HEADERS_TOO_LARGE':
		case 'E_HEADERS_TOO_MANY':
			return { kind: 'failed' };
		default:
			return { kind: 'uncertain' };
	}
}

async function submit(
	binding: WatchlistEmailBinding,
	message: EmailMessageBuilder
): Promise<EmailDeliveryResult> {
	try {
		const response = await binding.send(message);
		const id = response?.messageId;
		if (typeof id !== 'string' || id.length > 512) return { kind: 'uncertain' };
		const parts = acceptanceId.exec(id);
		if (parts?.[0] !== id || !dotAtom.test(parts[1]) || !dotAtom.test(parts[2])) {
			return { kind: 'uncertain' };
		}
		return { kind: 'delivered', messageId: await sha256(encoder.encode(id)) };
	} catch (error) {
		return classifyError(error);
	}
}

export async function sendEmailAlert({
	from,
	to,
	payload,
	origin,
	binding
}: {
	from: string;
	to: string;
	payload: PrivateWatchlistNotification;
	origin: string;
	binding: WatchlistEmailBinding;
}): Promise<EmailDeliveryResult> {
	if (
		!isWatchlistEmailMailbox(from) ||
		!isWatchlistEmailMailbox(to) ||
		!isLiveAlertOrigin(origin) ||
		!isWatchlistEmailBinding(binding)
	)
		return { kind: 'failed' };
	let context: ReturnType<typeof watchlistNotificationContext>;
	try {
		context = watchlistNotificationContext(payload, origin);
	} catch {
		return { kind: 'failed' };
	}
	if (!context) return { kind: 'failed' };
	const subject = `Trendivis alert · ${context.title}`;
	const text = [
		context.title,
		...context.fields.map(({ name, value }) => `${name}: ${value}`),
		context.footer.text
	].join('\n');
	if (encoder.encode(text).byteLength > 4096) return { kind: 'failed' };
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<EmailDeliveryResult>((resolve) => {
		timer = setTimeout(() => resolve({ kind: 'uncertain' }), timeoutMs);
	});
	try {
		return await Promise.race([submit(binding, { from, to, subject, text }), deadline]);
	} finally {
		clearTimeout(timer);
	}
}
