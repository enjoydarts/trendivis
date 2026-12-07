import {
	PRIVATE_ALERT_FRESHNESS_MS,
	PrivateWatchlistAlertStore,
	privateAlertLocations,
	type PrivateLiveAlertDestination
} from './private-watchlist-alert-store.ts';
import {
	digestCursor,
	privateAlertCurrentRanking,
	privateAlertDeliveryHours,
	privateAlertShifted,
	PrivateWatchlistDigestDispatch
} from './private-watchlist-digest-dispatch.ts';
import type { PrivateWatchlistNotification } from './private-watchlist-digest-envelope.ts';
import type { LiveAlertPolicyStatus } from './private-watchlist-live-configuration.ts';
import {
	isLiveAlertOrigin,
	type LiveAlertDeliveryResult
} from './private-watchlist-live-transport.ts';
import { AnalysisRequestError } from './workspace.ts';
import type { AnalysisBucket } from './artifacts.ts';

const minute = 60_000;
const leaseTime = 2 * minute;
const retryDelays = [minute, 5 * minute];
const attemptLimit = retryDelays.length + 1;
const databaseNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export interface PrivateLiveAlertOptions {
	key: CryptoKey | null;
	origin: URL | null;
	now?: () => number;
	fetchImpl?: typeof fetch;
	transportReady?: boolean;
}

interface Active<Credentials> {
	credentials: Credentials;
	revision: number;
	credentialVersion: number;
}

interface Configuration<Credentials> {
	status(): Promise<LiveAlertPolicyStatus>;
	active(): Promise<Active<Credentials> | null>;
}

type Send<Credentials> = (
	credentials: Credentials,
	payload: PrivateWatchlistNotification,
	origin: string,
	fetchImpl: typeof fetch | undefined,
	attempt: { eventId: string; now: number }
) => Promise<LiveAlertDeliveryResult>;
interface Claim {
	id: number;
	event_id: string;
	payload_json: string;
}
interface Attempt {
	id: number;
	attempts: number;
	sending_at: string;
}

export class PrivateWatchlistLiveAlerts<
	Destination extends PrivateLiveAlertDestination,
	Credentials
> {
	private readonly db: D1Database;
	private readonly destination: Destination;
	private readonly configuration: Configuration<Credentials>;
	private readonly send: Send<Credentials>;
	private readonly options: PrivateLiveAlertOptions;
	private readonly store: PrivateWatchlistAlertStore<Destination>;
	private readonly digests: PrivateWatchlistDigestDispatch;
	private readonly location;
	private readonly now: () => number;

	constructor(
		db: D1Database,
		bucket: AnalysisBucket,
		destination: Destination,
		configuration: Configuration<Credentials>,
		send: Send<Credentials>,
		options: PrivateLiveAlertOptions
	) {
		this.db = db;
		this.destination = destination;
		this.configuration = configuration;
		this.send = send;
		this.options = options;
		this.store = new PrivateWatchlistAlertStore(db, bucket, { destination, now: options.now });
		this.location = privateAlertLocations[destination];
		this.now = options.now ?? Date.now;
		this.digests = new PrivateWatchlistDigestDispatch(db, destination, this.now);
	}

	private cursorId(cursor?: string | null) {
		if (cursor === undefined || cursor === null) return undefined;
		try {
			const prefix = `${this.destination}:`;
			const decoded = cursor.length <= 36 ? atob(cursor) : '';
			const id = Number(decoded.slice(prefix.length));
			if (
				Number.isSafeInteger(id) &&
				id > 0 &&
				decoded === `${prefix}${id}` &&
				btoa(decoded) === cursor
			)
				return id;
		} catch {
			// Match the same invalid-cursor error for invalid Base64.
		}
		throw new AnalysisRequestError(
			400,
			'alert_cursor',
			`Invalid ${this.location.label} delivery history cursor`
		);
	}

	private activePolicy(fence: string, clock?: string) {
		return `EXISTS (SELECT 1 FROM ${this.location.policy} AS policy
			WHERE policy.id = 1 AND ${fence} AND ${this.location.gate} AND policy.cadence = 'immediate'
			AND alert.first_published_at > policy.activated_at
			${clock ? `AND (policy.rate_limited_until IS NULL OR policy.rate_limited_until <= ${clock})` : ''})`;
	}

	private clock(bind: string) {
		return this.now === Date.now ? `max(${bind}, ${databaseNow})` : bind;
	}

	private timestamp() {
		return new Date(this.now()).toISOString();
	}

	async overview(cursor?: string | null) {
		const [policy, { items, nextBeforeId }] = await Promise.all([
			this.configuration.status(),
			this.store.list(this.cursorId(cursor))
		]);
		const canAdvance =
			isLiveAlertOrigin(this.options.origin?.origin) &&
			this.options.key !== null &&
			this.options.transportReady !== false &&
			policy.enabled &&
			policy.sharingAllowed &&
			policy.configured &&
			policy.targetMatches !== false;
		return {
			policy,
			items,
			nextCursor: nextBeforeId === null ? null : btoa(`${this.destination}:${nextBeforeId}`),
			canAdvance
		};
	}

	async digestOverview(cursor?: string | null) {
		const { items, nextBeforeId } = await this.store.listDigests(
			digestCursor(this.destination, cursor)
		);
		return {
			items,
			nextCursor: nextBeforeId === null ? null : btoa(`digest:${this.destination}:${nextBeforeId}`)
		};
	}

	async advance(): Promise<boolean> {
		const reconciledDigest = await this.digests.reconcile();
		const origin = this.options.origin?.origin;
		if (!isLiveAlertOrigin(origin) || !this.options.key) return reconciledDigest;
		const reconciled = (await this.reconcile()) || reconciledDigest;
		if (this.options.transportReady === false) return reconciled;
		const active = await this.configuration.active();
		if (!active) return reconciled;
		let admitted = false;
		let dispatched = false;
		try {
			admitted = await this.store.admitNext();
		} finally {
			const policy = await this.store.policy();
			dispatched =
				policy.cadence === 'daily_digest'
					? await this.digests.advance(active, (payload, attempt) =>
							this.send(active.credentials, payload, origin, this.options.fetchImpl, attempt)
						)
					: await this.dispatch(active, origin);
		}
		return reconciled || admitted || dispatched;
	}

	private async reconcile() {
		const { outbox: table } = this.location;
		const clock = this.clock('?1');
		const now = this.timestamp();
		const results = await this.db.batch([
			this.db
				.prepare(
					`UPDATE ${table} SET
				status = CASE WHEN sending_at IS NULL THEN 'pending' ELSE 'uncertain' END,
				reason = CASE WHEN sending_at IS NULL THEN 'lease_expired' ELSE 'delivery_uncertain' END,
				lease_token = NULL, lease_expires_at = NULL, sending_at = NULL
				WHERE id IN (SELECT id FROM ${table} WHERE status = 'leased' AND digest_day IS NULL AND digest_id IS NULL AND lease_expires_at <= ${clock}
					ORDER BY lease_expires_at, id LIMIT 25)`
				)
				.bind(now),
			this.db
				.prepare(
					`UPDATE ${table} SET status = 'suppressed', reason = 'stale',
				lease_token = NULL, lease_expires_at = NULL
				WHERE id IN (SELECT alert.id FROM ${table} AS alert WHERE status IN ('pending', 'leased')
					AND digest_day IS NULL AND digest_id IS NULL AND sending_at IS NULL AND (first_published_at <= ${privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS)}
						OR NOT ${privateAlertCurrentRanking}) ORDER BY id LIMIT 25)`
				)
				.bind(now)
		]);
		return results.some(({ meta }) => meta.changes > 0);
	}

	private async dispatch(active: Active<Credentials>, origin: string) {
		const { outbox: table } = this.location;
		const token = crypto.randomUUID();
		const clock = this.clock('?2');
		const ready = `AND alert.attempts < ${attemptLimit}
			AND alert.first_published_at > ${privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS)}
			AND ${privateAlertDeliveryHours(clock)} AND ${privateAlertCurrentRanking} AND ${this.activePolicy('policy.revision = ?3', clock)}
			AND NOT EXISTS (SELECT 1 FROM ${table} AS running WHERE running.status = 'leased' AND running.sending_at IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM private_watchlist_digest_batches AS batch
				WHERE batch.destination = '${this.destination}' AND batch.status = 'leased' AND batch.sending_at IS NOT NULL)`;
		const claim = await this.db
			.prepare(
				`UPDATE ${table} SET status = 'leased', reason = NULL,
			lease_token = ?1, lease_expires_at = ${privateAlertShifted(clock, leaseTime)} WHERE id = (
				SELECT alert.id FROM ${table} AS alert WHERE alert.status = 'pending' AND alert.digest_day IS NULL AND alert.digest_id IS NULL AND alert.available_at <= ${clock}
				${ready} ORDER BY alert.available_at, alert.id LIMIT 1
			) RETURNING id, event_id, payload_json`
			)
			.bind(token, this.timestamp(), active.revision)
			.first<Claim>();
		if (!claim) return false;
		const payload = JSON.parse(claim.payload_json) as PrivateWatchlistNotification;

		// The durable sending marker is the last database operation before the external request.
		const attempt = await this.db
			.prepare(
				`UPDATE ${table} AS alert
			SET sending_at = ${clock}, attempts = attempts + 1,
				lease_expires_at = ${privateAlertShifted(clock, leaseTime)}
			WHERE id = ?4 AND status = 'leased' AND lease_token = ?1 AND lease_expires_at > ${clock}
			AND sending_at IS NULL ${ready} RETURNING id, attempts, sending_at`
			)
			.bind(token, this.timestamp(), active.revision, claim.id)
			.first<Attempt>();
		if (!attempt) {
			await this.db
				.prepare(
					`UPDATE ${table} SET status = 'pending', lease_token = NULL, lease_expires_at = NULL
				WHERE id = ? AND status = 'leased' AND lease_token = ? AND sending_at IS NULL`
				)
				.bind(claim.id, token)
				.run();
			return false;
		}
		const result = await this.send(active.credentials, payload, origin, this.options.fetchImpl, {
			eventId: claim.event_id,
			now: Date.parse(attempt.sending_at)
		});
		// After an acknowledged request, retry only the local commit if storage is interrupted.
		try {
			await this.settle(attempt, token, active, result);
		} catch {
			await this.settle(attempt, token, active, result);
		}
		return true;
	}

	private async settle(
		attempt: Attempt,
		token: string,
		active: Active<Credentials>,
		result: LiveAlertDeliveryResult
	) {
		const { outbox: table, policy, credentialVersion } = this.location;
		const now = this.timestamp();
		const clock = this.clock('?4');
		const ownership = `alert.id = ?1 AND alert.status = 'leased' AND alert.lease_token = ?2
			AND alert.attempts = ?3 AND alert.sending_at IS NOT NULL`;
		const args = [attempt.id, token, attempt.attempts, now];
		if (result.kind === 'limited') {
			const delay = Math.max(result.retryAfterMs, retryDelays[attempt.attempts - 1] ?? minute);
			const available = privateAlertShifted(clock, delay);
			const enabled = this.activePolicy(`policy.${credentialVersion} = ?5`);
			await this.db.batch([
				this.db
					.prepare(
						`UPDATE ${policy} SET rate_limited_until =
					max(coalesce(rate_limited_until, ${clock}), ${available}) WHERE id = 1 AND ${credentialVersion} = ?5
					AND EXISTS (SELECT 1 FROM ${table} AS alert WHERE ${ownership})`
					)
					.bind(...args, active.credentialVersion),
				this.db
					.prepare(
						`UPDATE ${table} AS alert SET
					status = CASE WHEN NOT ${enabled} THEN 'suppressed' WHEN attempts >= ${attemptLimit} THEN 'failed' ELSE 'pending' END,
					reason = CASE WHEN NOT ${enabled} THEN 'disabled' WHEN attempts >= ${attemptLimit} THEN 'delivery_failed' ELSE 'delivery_retry' END,
					available_at = ${available}, lease_token = NULL, lease_expires_at = NULL, sending_at = NULL
					WHERE ${ownership}`
					)
					.bind(...args, active.credentialVersion)
			]);
			return;
		}
		const status = result.kind;
		const reason =
			status === 'delivered'
				? null
				: status === 'uncertain'
					? 'delivery_uncertain'
					: 'delivery_failed';
		await this.db
			.prepare(
				`UPDATE ${table} AS alert SET status = ?5, reason = ?6,
			delivered_at = CASE WHEN ?5 = 'delivered' THEN ${clock} END, remote_message_id = ?7,
			lease_token = NULL, lease_expires_at = NULL, sending_at = NULL WHERE ${ownership}`
			)
			.bind(...args, status, reason, result.kind === 'delivered' ? result.messageId : null)
			.run();
	}
}
