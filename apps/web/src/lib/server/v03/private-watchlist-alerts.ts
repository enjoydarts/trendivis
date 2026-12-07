import type { AnalysisBucket } from './artifacts.ts';
import {
	PRIVATE_ALERT_DESTINATION,
	PRIVATE_ALERT_FRESHNESS_MS,
	PrivateWatchlistAlertStore,
	type PrivateWatchlistAlert
} from './private-watchlist-alert-store.ts';
import { AnalysisRequestError } from './workspace.ts';

const minute = 60_000;
const leaseTime = 2 * minute;
const retryDelays = [minute, 5 * minute];
const attemptLimit = retryDelays.length + 1;
const utcSql = '%Y-%m-%dT%H:%M:%fZ';

export function privateAlertShifted(clock: string, milliseconds: number) {
	return `strftime('${utcSql}', ${clock}, '${milliseconds / 1000} seconds')`;
}

export function privateAlertDeliveryHours(clock: string) {
	return `CAST(strftime('%H', ${clock}, '+9 hours') AS INTEGER) BETWEEN 7 AND 21`;
}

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

export const privateAlertCurrentRanking = `EXISTS (
	SELECT 1 FROM analysis_publications AS publication
	JOIN analysis_runs AS run ON run.sequence = publication.run_sequence
	WHERE publication.source = 'private' AND publication.scope = 'watchlist' AND publication.market = 'JP'
	  AND run.run_key = alert.first_run_key AND run.status = 'complete' AND run.published_at = alert.first_published_at
)`;

const activePolicy = `EXISTS (
	SELECT 1 FROM private_watchlist_alert_policy AS policy
	WHERE policy.id = 1 AND policy.enabled = 1 AND alert.first_published_at > policy.activated_at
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
		this.sendMock = options.sendMock;
	}

	async overview(cursor?: string | null) {
		const beforeId = cursorId(cursor);
		const [policy, history] = await Promise.all([this.store.policy(), this.store.list(beforeId)]);
		return {
			enabled: policy.enabled,
			dailyLimit: policy.dailyLimit,
			items: history.items,
			nextCursor: history.nextBeforeId === null ? null : btoa(`alerts:${history.nextBeforeId}`)
		};
	}

	setEnabled(enabled: boolean, dailyLimit?: number) {
		return this.store.setEnabled(enabled, dailyLimit);
	}

	async advance(): Promise<boolean> {
		let admitted = false;
		let dispatched = false;
		try {
			admitted = await this.store.admitNext();
		} finally {
			dispatched = await this.dispatchOne();
		}
		return admitted || dispatched;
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
				WHERE id IN (SELECT alert.id FROM private_watchlist_alerts AS alert WHERE destination = ?1
				  AND status IN ('pending', 'leased') AND (first_published_at <= ${freshAfter} OR NOT ${privateAlertCurrentRanking})
				  ORDER BY id LIMIT 25)`
				)
				.bind(PRIVATE_ALERT_DESTINATION, now),
			this.db
				.prepare(
					`UPDATE private_watchlist_alerts SET status = 'failed', reason = 'lease_expired', lease_token = NULL, lease_expires_at = NULL
				WHERE id IN (SELECT id FROM private_watchlist_alerts WHERE destination = ?1 AND status = 'leased'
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
				SELECT alert.id FROM private_watchlist_alerts AS alert WHERE destination = ?3 AND attempts < ?4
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
