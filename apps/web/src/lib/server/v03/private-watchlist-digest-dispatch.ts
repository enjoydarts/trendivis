import {
	PRIVATE_ALERT_DESTINATION,
	PRIVATE_ALERT_FRESHNESS_MS,
	privateAlertLocations,
	type PrivateAlertDestination
} from './private-watchlist-alert-store.ts';
import type { PrivateWatchlistDigestPayload } from './private-watchlist-digest-envelope.ts';
import type { LiveAlertDeliveryResult } from './private-watchlist-live-transport.ts';
import { AnalysisRequestError } from './workspace.ts';

const minute = 60_000;
const leaseDuration = 2 * minute;
const retryDelays = [minute, 5 * minute];
const attemptLimit = retryDelays.length + 1;
const maxMembers = 100;
const utcFormat = '%Y-%m-%dT%H:%M:%fZ';
const batchTable = 'private_watchlist_digest_batches';

export const privateAlertCurrentRanking = `EXISTS (
	SELECT 1 FROM analysis_publications AS publication
	JOIN analysis_runs AS run ON run.sequence = publication.run_sequence
	WHERE publication.source = 'private' AND publication.scope = 'watchlist' AND publication.market = 'JP'
	  AND run.run_key = alert.first_run_key AND run.status = 'complete' AND run.published_at = alert.first_published_at
)`;

export function privateAlertShifted(clock: string, milliseconds: number) {
	return `strftime('${utcFormat}', ${clock}, '${milliseconds / 1000} seconds')`;
}

export function privateAlertDeliveryHours(clock: string) {
	return `CAST(strftime('%H', ${clock}, '+9 hours') AS INTEGER) BETWEEN 7 AND 21`;
}

function localDay(clock: string) {
	return `strftime('%Y-%m-%d', ${clock}, '+9 hours')`;
}

function localHour(clock: string) {
	return `strftime('%H', ${clock}, '+9 hours')`;
}

function openSlot(clock: string) {
	return `batch.slot_day = ${localDay(clock)} AND ${localHour(clock)} = '21'`;
}

function closedSlot(slot: string, clock: string) {
	return `(${slot} < ${localDay(clock)} OR (${slot} = ${localDay(clock)} AND ${localHour(clock)} >= '22'))`;
}

function freshMember(clock: string, activation: string) {
	return `alert.first_published_at > ${privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS)}
		AND alert.first_published_at > ${activation} AND ${privateAlertCurrentRanking}`;
}

export function digestCursor(destination: PrivateAlertDestination, cursor?: string | null) {
	if (cursor === null || cursor === undefined) return undefined;
	try {
		const decoded = cursor.length <= 48 ? atob(cursor) : '';
		const id = Number(decoded.slice(`digest:${destination}:`.length));
		if (
			Number.isSafeInteger(id) &&
			id > 0 &&
			decoded === `digest:${destination}:${id}` &&
			btoa(decoded) === cursor
		)
			return id;
	} catch {
		// Invalid encodings share the same error as a cursor for a different channel.
	}
	throw new AnalysisRequestError(400, 'alert_cursor', 'Invalid digest history cursor');
}

interface ActiveDigestPolicy {
	revision: number;
	credentialVersion: number;
}

interface DigestClaim {
	id: number;
	slot_day: string;
	payload_json: string;
}

interface DigestAttempt {
	id: number;
	attempts: number;
	sending_at: string;
}

type SendDigest = (
	payload: PrivateWatchlistDigestPayload,
	attempt: { eventId: string; now: number }
) => Promise<LiveAlertDeliveryResult>;

export class PrivateWatchlistDigestDispatch {
	private readonly db: D1Database;
	private readonly destination: PrivateAlertDestination;
	private readonly now: () => number;
	private readonly location;
	private readonly version: string;
	private readonly live: boolean;

	constructor(db: D1Database, destination: PrivateAlertDestination, now = Date.now) {
		this.db = db;
		this.destination = destination;
		this.now = now;
		this.location = privateAlertLocations[destination];
		this.live = destination !== PRIVATE_ALERT_DESTINATION;
		this.version =
			'credentialVersion' in this.location ? `policy.${this.location.credentialVersion}` : '0';
	}

	private clock(bind: string) {
		return this.now === Date.now ? `max(${bind}, strftime('${utcFormat}', 'now'))` : bind;
	}

	private timestamp() {
		return new Date(this.now()).toISOString();
	}

	private matchPolicy(extra = '') {
		return `EXISTS (SELECT 1 FROM ${this.location.policy} AS policy WHERE policy.id = 1
			AND ${this.location.gate} AND policy.cadence = 'daily_digest' AND policy.activated_at = batch.activated_at
			AND ${this.version} = batch.credential_version ${extra})`;
	}

	private validMembers(clock: string) {
		return `(SELECT COUNT(*) FROM ${this.location.outbox} AS alert WHERE alert.digest_id = batch.id
			AND alert.status = 'pending' AND alert.digest_day = batch.slot_day
			AND ${freshMember(clock, 'batch.activated_at')}) = batch.member_count`;
	}

	private propagate(id: number) {
		const status = this.live
			? 'batch.status'
			: "CASE WHEN batch.status = 'uncertain' THEN 'failed' ELSE batch.status END";
		const reason = this.live
			? 'batch.reason'
			: "CASE WHEN batch.status = 'uncertain' THEN 'delivery_failed' ELSE batch.reason END";
		const receipt = this.live ? ', remote_message_id = batch.remote_message_id' : '';
		return this.db
			.prepare(
				`UPDATE ${this.location.outbox} AS alert
			SET status = ${status}, reason = ${reason}, attempts = batch.attempts, delivered_at = batch.delivered_at ${receipt}
			FROM ${batchTable} AS batch
			WHERE batch.id = ?1 AND batch.destination = ?2 AND batch.status IN ('delivered','suppressed','failed','uncertain')
			AND alert.digest_id = batch.id AND alert.status = 'pending'`
			)
			.bind(id, this.destination);
	}

	async reconcile(): Promise<boolean> {
		const clock = this.clock('?1');
		const now = this.timestamp();
		const eligible = this.matchPolicy();
		const timeClosed = closedSlot('batch.slot_day', clock);
		const invalid = `(NOT ${eligible} OR ${timeClosed} OR NOT (${this.validMembers(clock)}))`;
		const due = `batch.destination = ?2 AND batch.status IN ('pending','leased') AND
			((batch.status = 'leased' AND batch.lease_expires_at <= ${clock}) OR (batch.sending_at IS NULL AND ${invalid}))`;
		const row = await this.db
			.prepare(
				`SELECT batch.id FROM ${batchTable} AS batch
			WHERE ${due} ORDER BY batch.slot_day, batch.id LIMIT 1`
			)
			.bind(now, this.destination)
			.first<{ id: number }>();
		let reconciled = false;
		if (row) {
			const [updated] = await this.db.batch([
				this.db
					.prepare(
						`UPDATE ${batchTable} AS batch SET
					status = CASE WHEN sending_at IS NOT NULL THEN 'uncertain' WHEN ${invalid} THEN 'suppressed' ELSE 'pending' END,
					reason = CASE WHEN sending_at IS NOT NULL THEN 'delivery_uncertain' WHEN NOT ${eligible} THEN 'disabled'
						WHEN ${timeClosed} OR NOT (${this.validMembers(clock)}) THEN 'stale' ELSE 'lease_expired' END,
					lease_token = NULL, lease_expires_at = NULL, sending_at = NULL
					WHERE batch.id = ?3 AND ${due}`
					)
					.bind(now, this.destination, row.id),
				this.propagate(row.id)
			]);
			reconciled = updated.meta.changes > 0;
		}
		const { outbox } = this.location;
		const unsettled = await this.db
			.prepare(
				`UPDATE ${outbox} SET status = 'suppressed', reason = 'stale' WHERE id IN (
			SELECT alert.id FROM ${outbox} AS alert WHERE alert.digest_id IS NULL AND alert.digest_day IS NOT NULL
			AND alert.status = 'pending' AND (${closedSlot('alert.digest_day', clock)}
				OR alert.first_published_at <= ${privateAlertShifted(clock, -PRIVATE_ALERT_FRESHNESS_MS)}
				OR NOT ${privateAlertCurrentRanking}) ORDER BY alert.digest_day, alert.id LIMIT 25
		)`
			)
			.bind(this.timestamp())
			.run();
		return reconciled || unsettled.meta.changes > 0;
	}

	private async seal(active: ActiveDigestPolicy) {
		const clock = this.clock('?1');
		const { outbox, policy, gate } = this.location;
		const selectMembers = (
			date: string,
			tick: string,
			activation: string
		) => `SELECT alert.id, alert.payload_json, alert.first_published_at, alert.event_id
			FROM ${outbox} AS alert WHERE alert.digest_day = ${date} AND alert.digest_id IS NULL AND alert.status = 'pending'
			AND ${freshMember(tick, activation)} ORDER BY alert.first_published_at, alert.event_id, alert.id LIMIT ${maxMembers}`;
		const timestamp = this.timestamp();
		const [sealed] = await this.db.batch([
			this.db
				.prepare(
					`WITH tick AS (SELECT ${clock} AS at), configured AS (
				SELECT policy.activated_at FROM ${policy} AS policy
				WHERE policy.id = 1 AND ${gate} AND policy.cadence = 'daily_digest' AND policy.revision = ?3 AND ${this.version} = ?4
			), members AS (
				${selectMembers(`(SELECT ${localDay('at')} FROM tick)`, '(SELECT at FROM tick)', '(SELECT activated_at FROM configured)')}
			)
			INSERT INTO ${batchTable}(destination, slot_day, credential_version, activated_at, payload_json, member_count, status, created_at, available_at)
			SELECT ?2, ${localDay('tick.at')}, ?4, activated_at, json_object(
				'kind', 'daily_digest', 'slotDay', ${localDay('tick.at')}, 'count', (SELECT count(*) FROM members),
				'highlights', json((SELECT json_group_array(json(payload_json)) FROM (SELECT payload_json FROM members ORDER BY first_published_at, event_id, id LIMIT 5)))
			), (SELECT count(*) FROM members), 'pending', tick.at, tick.at
			FROM configured CROSS JOIN tick WHERE ${localHour('tick.at')} = '21' AND EXISTS (SELECT 1 FROM members)
			ON CONFLICT(destination, slot_day) DO NOTHING`
				)
				.bind(timestamp, this.destination, active.revision, active.credentialVersion),
			this.db
				.prepare(
					`WITH new_batch AS (
				SELECT id, slot_day, created_at, activated_at FROM ${batchTable} WHERE destination = ?1 ORDER BY id DESC LIMIT 1
			), members AS (
				${selectMembers('(SELECT slot_day FROM new_batch)', '(SELECT created_at FROM new_batch)', '(SELECT activated_at FROM new_batch)')}
			)
			UPDATE ${outbox} SET digest_id = (SELECT id FROM new_batch)
			WHERE changes() = 1 AND id IN (SELECT id FROM members)`
				)
				.bind(this.destination),
			// The CHECK constraint rolls back the transaction if the sealed count and attachments differ.
			this.db
				.prepare(
					`UPDATE ${batchTable} AS batch SET member_count = 0
				WHERE batch.destination = ?2 AND batch.slot_day = ${localDay(clock)} AND batch.status = 'pending'
				AND batch.member_count <> (SELECT COUNT(*) FROM ${outbox} WHERE digest_id = batch.id)`
				)
				.bind(timestamp, this.destination)
		]);
		return sealed.meta.changes > 0;
	}

	async advance(active: ActiveDigestPolicy, send: SendDigest): Promise<boolean> {
		const sealed = await this.seal(active);
		const token = crypto.randomUUID();
		const clock = this.clock('?1');
		const throttle = this.live
			? ` AND (policy.rate_limited_until IS NULL OR policy.rate_limited_until <= ${clock})`
			: '';
		const individualSend = this.live
			? `AND NOT EXISTS (SELECT 1 FROM ${this.location.outbox} WHERE status = 'leased' AND sending_at IS NOT NULL)`
			: '';
		const ready = `batch.destination = ?2 AND batch.credential_version = ?4 AND ${openSlot(clock)}
			AND ${this.matchPolicy(`AND policy.revision = ?3 ${throttle}`)} AND ${this.validMembers(clock)}
			AND batch.attempts < ${attemptLimit} ${individualSend}`;
		const claim = await this.db
			.prepare(
				`UPDATE ${batchTable} SET status = 'leased', reason = NULL,
			lease_token = ?5, lease_expires_at = ${privateAlertShifted(clock, leaseDuration)} WHERE id = (
				SELECT batch.id FROM ${batchTable} AS batch WHERE batch.status = 'pending' AND batch.available_at <= ${clock}
				AND ${ready} ORDER BY batch.id LIMIT 1
			) RETURNING id, slot_day, payload_json`
			)
			.bind(this.timestamp(), this.destination, active.revision, active.credentialVersion, token)
			.first<DigestClaim>();
		if (!claim) return sealed;
		const payload = JSON.parse(claim.payload_json) as PrivateWatchlistDigestPayload;
		const started = await this.db
			.prepare(
				`UPDATE ${batchTable} AS batch SET sending_at = ${clock},
			lease_expires_at = ${privateAlertShifted(clock, leaseDuration)}, attempts = attempts + 1
			WHERE batch.id = ?6 AND batch.status = 'leased' AND batch.lease_token = ?5
			AND batch.sending_at IS NULL AND batch.lease_expires_at > ${clock} AND ${ready}
			RETURNING id, attempts, sending_at`
			)
			.bind(
				this.timestamp(),
				this.destination,
				active.revision,
				active.credentialVersion,
				token,
				claim.id
			)
			.first<DigestAttempt>();
		if (!started) {
			await this.db
				.prepare(
					`UPDATE ${batchTable} SET status = 'pending', lease_token = NULL, lease_expires_at = NULL
				WHERE id = ? AND status = 'leased' AND lease_token = ? AND sending_at IS NULL`
				)
				.bind(claim.id, token)
				.run();
			return sealed;
		}
		let result: LiveAlertDeliveryResult;
		try {
			result = await send(payload, {
				eventId: `digest:${claim.slot_day}`,
				now: Date.parse(started.sending_at)
			});
		} catch {
			result = { kind: 'uncertain' };
		}
		try {
			await this.settle(started, token, result);
		} catch {
			// Retry the durable receipt update without another send.
			await this.settle(started, token, result);
		}
		return true;
	}

	private async settle(attempt: DigestAttempt, token: string, result: LiveAlertDeliveryResult) {
		const clock = this.clock('?4');
		const args = [attempt.id, token, attempt.attempts, this.timestamp()];
		const owns = `batch.id = ?1 AND batch.status = 'leased' AND batch.lease_token = ?2
			AND batch.attempts = ?3 AND batch.sending_at IS NOT NULL`;
		const statements: D1PreparedStatement[] = [];
		if (result.kind === 'limited') {
			const delay = Math.max(retryDelays[attempt.attempts - 1] ?? minute, result.retryAfterMs);
			const available = privateAlertShifted(clock, delay);
			const samePolicy = this.matchPolicy();
			if ('credentialVersion' in this.location) {
				statements.push(
					this.db
						.prepare(
							`UPDATE ${this.location.policy} AS policy SET rate_limited_until =
					max(coalesce(rate_limited_until, ${clock}), ${available}) WHERE id = 1
					AND EXISTS (SELECT 1 FROM ${batchTable} AS batch WHERE ${owns} AND batch.credential_version = ${this.version})`
						)
						.bind(...args)
				);
			}
			statements.push(
				this.db
					.prepare(
						`UPDATE ${batchTable} AS batch SET
				status = CASE WHEN NOT ${samePolicy} OR NOT (${openSlot(available)}) THEN 'suppressed'
					WHEN attempts >= ${attemptLimit} THEN 'failed' ELSE 'pending' END,
				reason = CASE WHEN NOT ${samePolicy} THEN 'disabled' WHEN NOT (${openSlot(available)}) THEN 'stale'
					WHEN attempts >= ${attemptLimit} THEN 'delivery_failed' ELSE 'delivery_retry' END,
				available_at = ${available}, lease_token = NULL, lease_expires_at = NULL, sending_at = NULL WHERE ${owns}`
					)
					.bind(...args)
			);
		} else {
			const reason =
				result.kind === 'delivered'
					? null
					: result.kind === 'uncertain'
						? 'delivery_uncertain'
						: 'delivery_failed';
			statements.push(
				this.db
					.prepare(
						`UPDATE ${batchTable} AS batch SET status = ?5, reason = ?6,
				delivered_at = CASE WHEN ?5 = 'delivered' THEN ${clock} END, remote_message_id = ?7,
				lease_token = NULL, lease_expires_at = NULL, sending_at = NULL WHERE ${owns}`
					)
					.bind(...args, result.kind, reason, result.kind === 'delivered' ? result.messageId : null)
			);
		}
		statements.push(this.propagate(attempt.id));
		await this.db.batch(statements);
	}
}
