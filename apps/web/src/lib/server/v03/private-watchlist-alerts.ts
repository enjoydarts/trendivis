import { sha256, type AnalysisBucket } from './artifacts.ts';
import {
	PRIVATE_ALERT_DESTINATION,
	PRIVATE_ALERT_FRESHNESS_MS,
	PrivateWatchlistAlertStore,
	type PrivateWatchlistAlert,
	type PrivateWatchlistAlertCadence
} from './private-watchlist-alert-store.ts';
import {
	digestCursor,
	privateAlertCurrentRanking,
	privateAlertDeliveryHours,
	privateAlertShifted,
	PrivateWatchlistDigestDispatch
} from './private-watchlist-digest-dispatch.ts';
import {
	watchlistDigestContext,
	type PrivateWatchlistDigestPayload
} from './private-watchlist-digest-envelope.ts';
import type { LiveAlertDeliveryResult } from './private-watchlist-live-transport.ts';
import { AnalysisRequestError } from './workspace.ts';

export { privateAlertCurrentRanking, privateAlertDeliveryHours, privateAlertShifted };

const minute = 60_000;
const leaseTime = 2 * minute;
const retryDelays = [minute, 5 * minute];
const attemptLimit = retryDelays.length + 1;
const utcSql = '%Y-%m-%dT%H:%M:%fZ';

type AlertPayload = NonNullable<PrivateWatchlistAlert['payload']>;
interface MockDiscordMessage {
	allowed_mentions: { parse: [] };
	embeds: { title: string; fields: { name: string; value: string }[]; footer: { text: string } }[];
}

export class MockAlertDeliveryFailure extends Error {
	readonly retryable: boolean;
	constructor(retryable: boolean) {
		super('Mock alert delivery failed');
		this.retryable = retryable;
	}
}

interface DeliveryClaim {
	id: number;
	attempts: number;
	payload_json: string;
}

const activePolicy = `EXISTS (
	SELECT 1 FROM private_watchlist_alert_policy AS policy
	WHERE policy.id = 1 AND policy.enabled = 1 AND policy.cadence = 'immediate' AND alert.first_published_at > policy.activated_at
)`;

function cursorId(cursor?: string | null): number | undefined {
	if (cursor === null || cursor === undefined) return undefined;
	try {
		if (cursor.length <= 32) {
			const decoded = atob(cursor);
			const match = /^alerts:([1-9][0-9]{0,15})$/.exec(decoded);
			const id = Number(match?.[1]);
			if (Number.isSafeInteger(id) && id > 0 && btoa(decoded) === cursor) return id;
		}
	} catch {
		// Fall through to the same invalid-cursor error.
	}
	throw new AnalysisRequestError(400, 'alert_cursor', 'Invalid alert history cursor');
}

function mockMessage(payload: AlertPayload): MockDiscordMessage {
	return {
		allowed_mentions: { parse: [] },
		embeds: [
			{
				title: `${payload.symbol} · JP · ${payload.direction}`,
				fields: [
					{ name: 'Signal', value: `${payload.strategyId} · ${payload.session}` },
					{
						name: 'Score',
						value: `${payload.score}/100 · ${payload.grade} · Rank ${payload.rank}`
					},
					{
						name: 'Coverage',
						value: `${payload.coverage.included}/${payload.coverage.requested} watchlist symbols`
					},
					{ name: 'Observed', value: payload.asOf },
					{ name: 'First published', value: payload.firstPublishedAt },
					...payload.evidence.map(({ group, points }) => ({
						name: group,
						value: `${points} points`
					})),
					{ name: 'Ranking', value: `/market-data/watchlist/analysis?date=${payload.session}` }
				],
				footer: { text: 'Trendivis research preview · Technical signal only · Mock delivery' }
			}
		]
	};
}

export class PrivateWatchlistAlerts {
	private readonly db: D1Database;
	private readonly store: PrivateWatchlistAlertStore;
	private readonly digests: PrivateWatchlistDigestDispatch;
	private readonly now: () => number;
	private readonly databaseClock: boolean;
	private readonly sendMock?: (message: MockDiscordMessage) => Promise<void>;

	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		options: { now?: () => number; sendMock?: (message: MockDiscordMessage) => Promise<void> } = {}
	) {
		this.db = db;
		this.now = options.now ?? Date.now;
		this.databaseClock = options.now === undefined || options.now === Date.now;
		this.store = new PrivateWatchlistAlertStore(db, bucket, { now: options.now });
		this.digests = new PrivateWatchlistDigestDispatch(db, PRIVATE_ALERT_DESTINATION, this.now);
		this.sendMock = options.sendMock;
	}

	async overview(cursor?: string | null) {
		const beforeId = cursorId(cursor);
		const [policy, history] = await Promise.all([this.store.policy(), this.store.list(beforeId)]);
		return {
			enabled: policy.enabled,
			dailyLimit: policy.dailyLimit,
			cadence: policy.cadence,
			items: history.items,
			nextCursor: history.nextBeforeId === null ? null : btoa(`alerts:${history.nextBeforeId}`)
		};
	}

	async digestOverview(cursor?: string | null) {
		const { items, nextBeforeId } = await this.store.listDigests(
			digestCursor(PRIVATE_ALERT_DESTINATION, cursor)
		);
		return {
			items,
			nextCursor:
				nextBeforeId === null ? null : btoa(`digest:${PRIVATE_ALERT_DESTINATION}:${nextBeforeId}`)
		};
	}

	setEnabled(enabled: boolean, dailyLimit?: number, cadence?: PrivateWatchlistAlertCadence) {
		return this.store.setEnabled(enabled, dailyLimit, cadence);
	}

	async advance(): Promise<boolean> {
		const reconciled = await this.digests.reconcile();
		let admitted = false;
		let dispatched = false;
		try {
			admitted = await this.store.admitNext();
		} finally {
			const policy = await this.store.policy();
			dispatched =
				policy.cadence === 'daily_digest'
					? await this.digests.advance(
							{ revision: policy.revision, credentialVersion: 0 },
							(payload) => this.sendDigest(payload)
						)
					: await this.dispatchOne();
		}
		return reconciled || admitted || dispatched;
	}

	private async sendDigest(
		payload: PrivateWatchlistDigestPayload
	): Promise<LiveAlertDeliveryResult> {
		const preview = watchlistDigestContext(payload);
		if (!preview) return { kind: 'failed' };
		const message: MockDiscordMessage = {
			allowed_mentions: { parse: [] },
			embeds: [
				{
					...preview,
					footer: { text: 'Trendivis research preview · Technical signals only · Mock delivery' }
				}
			]
		};
		try {
			await this.sendMock?.(message);
			return {
				kind: 'delivered',
				messageId: await sha256(new TextEncoder().encode(JSON.stringify(message)))
			};
		} catch (cause) {
			if (cause instanceof MockAlertDeliveryFailure)
				return cause.retryable ? { kind: 'limited', retryAfterMs: 0 } : { kind: 'failed' };
			return { kind: 'uncertain' };
		}
	}

	private transitionTime(boundTime: string) {
		return this.databaseClock ? `max(${boundTime}, strftime('${utcSql}', 'now'))` : boundTime;
	}

	private async dispatchOne() {
		if (!(await this.store.policy()).enabled) return false;
		const now = new Date(this.now()).toISOString();
		const clock = this.transitionTime('?2');
		const freshAfter = privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS);
		const [stale, exhausted] = await this.db.batch([
			this.db
				.prepare(
					`UPDATE private_watchlist_alerts SET status = 'suppressed', reason = 'stale', lease_token = NULL, lease_expires_at = NULL
				WHERE id IN (SELECT alert.id FROM private_watchlist_alerts AS alert WHERE destination = ?1 AND digest_day IS NULL AND digest_id IS NULL
				  AND status IN ('pending', 'leased') AND (first_published_at <= ${freshAfter} OR NOT ${privateAlertCurrentRanking})
				  ORDER BY id LIMIT 25)`
				)
				.bind(PRIVATE_ALERT_DESTINATION, now),
			this.db
				.prepare(
					`UPDATE private_watchlist_alerts SET status = 'failed', reason = 'lease_expired', lease_token = NULL, lease_expires_at = NULL
				WHERE id IN (SELECT id FROM private_watchlist_alerts WHERE destination = ?1 AND digest_day IS NULL AND digest_id IS NULL AND status = 'leased'
				  AND lease_expires_at <= ${clock} AND attempts >= ?3 ORDER BY id LIMIT 25)`
				)
				.bind(PRIVATE_ALERT_DESTINATION, now, attemptLimit)
		]);
		const reconciled = stale.meta.changes > 0 || exhausted.meta.changes > 0;
		const leaseToken = crypto.randomUUID();
		const claim = await this.db
			.prepare(
				`UPDATE private_watchlist_alerts SET status = 'leased', reason = NULL, attempts = attempts + 1,
			  lease_token = ?1, lease_expires_at = ${privateAlertShifted(clock, leaseTime)} WHERE id = (
				SELECT alert.id FROM private_watchlist_alerts AS alert WHERE destination = ?3 AND digest_day IS NULL AND digest_id IS NULL AND attempts < ?4
				  AND ((status = 'pending' AND available_at <= ${clock}) OR (status = 'leased' AND lease_expires_at <= ${clock}))
				  AND first_published_at > ${freshAfter} AND ${privateAlertDeliveryHours(clock)} AND ${privateAlertCurrentRanking} AND ${activePolicy}
				ORDER BY available_at, id LIMIT 1
			) RETURNING id, attempts, payload_json`
			)
			.bind(leaseToken, new Date(this.now()).toISOString(), PRIVATE_ALERT_DESTINATION, attemptLimit)
			.first<DeliveryClaim>();
		if (!claim) return reconciled;
		let message: MockDiscordMessage;
		try {
			message = mockMessage(JSON.parse(claim.payload_json) as AlertPayload);
			await this.sendMock?.(message);
		} catch (cause) {
			await this.recordFailure(
				claim,
				leaseToken,
				!(cause instanceof MockAlertDeliveryFailure) || cause.retryable
			);
			return true;
		}
		await this.recordReceipt(claim, leaseToken, message);
		return true;
	}

	private async recordFailure(claim: DeliveryClaim, leaseToken: string, retryable: boolean) {
		const delay = retryable ? retryDelays[claim.attempts - 1] : undefined;
		const clock = this.transitionTime('?3');
		await this.db
			.prepare(
				`UPDATE private_watchlist_alerts SET status = ?1, reason = ?2, available_at = ${privateAlertShifted(clock, delay ?? 0)},
			  lease_token = NULL, lease_expires_at = NULL
			WHERE id = ?4 AND status = 'leased' AND lease_token = ?5 AND lease_expires_at > ${clock}`
			)
			.bind(
				delay === undefined ? 'failed' : 'pending',
				delay === undefined ? 'delivery_failed' : 'delivery_retry',
				new Date(this.now()).toISOString(),
				claim.id,
				leaseToken
			)
			.run();
	}

	private async recordReceipt(
		claim: DeliveryClaim,
		leaseToken: string,
		message: MockDiscordMessage
	) {
		const clock = this.transitionTime('?1');
		await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO private_watchlist_mock_receipts (alert_id, attempt, delivered_at, message_json)
				SELECT id, attempts, ${clock}, ?2 FROM private_watchlist_alerts AS alert
				WHERE id = ?3 AND status = 'leased' AND lease_token = ?4 AND lease_expires_at > ${clock}
				  AND first_published_at > ${privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS)} AND ${privateAlertDeliveryHours(clock)}
				  AND ${privateAlertCurrentRanking} AND ${activePolicy}
				ON CONFLICT (alert_id) DO NOTHING`
				)
				.bind(new Date(this.now()).toISOString(), JSON.stringify(message), claim.id, leaseToken),
			this.db
				.prepare(
					`UPDATE private_watchlist_alerts SET status = 'delivered',
				  delivered_at = (SELECT delivered_at FROM private_watchlist_mock_receipts WHERE alert_id = ?1),
				  lease_token = NULL, lease_expires_at = NULL WHERE id = ?1 AND status = 'leased' AND lease_token = ?2
				  AND EXISTS (SELECT 1 FROM private_watchlist_mock_receipts WHERE alert_id = ?1 AND attempt = ?3)`
				)
				.bind(claim.id, leaseToken, claim.attempts)
		]);
	}
}
