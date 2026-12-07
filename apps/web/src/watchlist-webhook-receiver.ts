import {
	isWatchlistWebhookSecret,
	isWatchlistWebhookTarget,
	verifyWatchlistWebhook,
	WEBHOOK_RECEIVER_URL
} from './lib/server/v03/private-watchlist-webhook-wire.ts';
import { isLiveAlertOrigin } from './lib/server/v03/private-watchlist-live-transport.ts';

interface ReceiverEnvironment {
	DB: D1Database;
	WATCHLIST_WEBHOOK_SECRET?: string;
	WATCHLIST_WEBHOOK_TARGET?: string;
	WATCHLIST_WEBHOOK_ISSUER?: string;
}

interface ReceiptRow {
	receipt: string;
	body_json: string;
}

export function createWatchlistWebhookReceiver({ now = Date.now }: { now?: () => number } = {}) {
	return {
		async fetch(request: Request, env: ReceiverEnvironment): Promise<Response> {
			if (request.url !== WEBHOOK_RECEIVER_URL) return new Response(null, { status: 404 });
			if (request.method !== 'POST') return new Response(null, { status: 405 });
			const {
				DB: db,
				WATCHLIST_WEBHOOK_ISSUER: issuer,
				WATCHLIST_WEBHOOK_TARGET: target,
				WATCHLIST_WEBHOOK_SECRET: secret
			} = env;
			if (
				!db ||
				!isLiveAlertOrigin(issuer) ||
				!isWatchlistWebhookTarget(target) ||
				!isWatchlistWebhookSecret(secret)
			)
				return new Response(null, { status: 503 });

			let evidence: Awaited<ReturnType<typeof verifyWatchlistWebhook>>;
			try {
				evidence = await verifyWatchlistWebhook(request, {
					issuer,
					target,
					secret,
					now
				});
			} catch {
				return new Response(null, { status: 401 });
			}
			if (!evidence) return new Response(null, { status: 401 });
			const { eventId, receipt, body } = evidence;
			try {
				const [, selected] = await db.batch<ReceiptRow>([
					db
						.prepare(
							'INSERT INTO watchlist_webhook_receipts(issuer,event_id,receipt,body_json,accepted_at) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(issuer,event_id) DO NOTHING'
						)
						.bind(issuer, eventId, receipt, body, new Date(now()).toISOString()),
					db
						.prepare(
							'SELECT receipt,body_json FROM watchlist_webhook_receipts WHERE issuer = ?1 AND event_id = ?2'
						)
						.bind(issuer, eventId)
				]);
				const row = selected.results[0];
				if (!row) return new Response(null, { status: 503 });
				return row.receipt === receipt && row.body_json === body
					? Response.json({ receipt })
					: new Response(null, { status: 409 });
			} catch {
				return new Response(null, { status: 503 });
			}
		}
	};
}

export default createWatchlistWebhookReceiver();
