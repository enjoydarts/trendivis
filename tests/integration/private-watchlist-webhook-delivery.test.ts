import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Instrument, SignalEvent } from '@trendivis/contracts';
import type { V03RankedCandidate } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { DiscordAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-configuration.ts';
import { PrivateWatchlistDiscordAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-alerts.ts';
import { WebhookAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-configuration.ts';
import { PrivateWatchlistWebhookAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-alerts.ts';
import type { WatchlistWebhookBinding } from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-transport.ts';
import {
	verifyWatchlistWebhook,
	WEBHOOK_RECEIVER_URL
} from '../../apps/web/src/lib/server/v03/private-watchlist-webhook-wire.ts';
import type { WatchlistAnalysisPublication } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const session = '2026-08-24';
const observedAt = `${session}T08:05:00.000Z`;
const publishedAt = `${session}T11:00:00.000Z`;
const origin = new URL('https://installation.invalid');
const target = 'local-receiver';
const secret = Buffer.alloc(32, 23).toString('base64url');
const eventId = 'e'.repeat(64);
const settings = { enabled: true, sharingAllowed: true, dailyLimit: 10 };
const instrument: Instrument = {
	id: 'jquants:72030',
	provider: 'jquants',
	market: 'JP',
	symbol: '72030',
	name: 'Synthetic listing',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	mic: 'XTKS',
	asset: 'stock'
};

async function fixture(t: TestContext) {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {};',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const { DB: db, HISTORY: bucket } = await runtime.getBindings<{
		DB: D1Database;
		HISTORY: R2Bucket;
	}>();
	for (const name of [
		'002_analysis_batch',
		'008_passkeys',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'049_private_watchlist_digests',
		'029_private_watchlist_alerts',
		'050_private_watchlist_mock_digest',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts',
		'044_private_watchlist_discord',
		'051_private_watchlist_discord_digest',
		'048_private_watchlist_webhook_alerts',
		'054_private_watchlist_webhook_digest',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			(name === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((query) => query.trim())
				.map((query) => db.prepare(query))
		);
	}
	let clock = Date.parse(`${session}T10:55:00.000Z`);
	const now = () => clock;
	const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(19), 'AES-GCM', false, [
		'encrypt',
		'decrypt'
	]);
	const owner = { tokenHash: 'synthetic-owner-session', issuedAt: Date.now() };
	await db.batch([
		db.prepare("INSERT INTO passkey_owner VALUES (1, 'owner')"),
		db
			.prepare(
				`INSERT INTO passkey_credentials (id,label,public_key,sign_count,transports,created_at)
			VALUES ('credential','owner',X'00',0,'[]',?)`
			)
			.bind(owner.issuedAt),
		db
			.prepare("INSERT INTO passkey_sessions VALUES (?,'credential',?,?)")
			.bind(owner.tokenHash, owner.issuedAt, owner.issuedAt + 30 * 60_000)
	]);
	const webhook = new WebhookAlertConfiguration(db, key, now);
	await webhook.saveDestination({ target, secret }, owner);
	await webhook.configure(settings, owner, 1);
	const discord = new DiscordAlertConfiguration(db, key, now);
	await discord.saveWebhook(
		'https://discord.com/api/webhooks/123456789012345678/synthetic-discord-token',
		owner
	);
	await discord.configure(settings, owner, 1);
	const batch = new AnalysisBatchStore<WatchlistAnalysisPublication>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now,
		publicationEvents: ({ analysis }) => analysis.events
	});
	return {
		db,
		bucket,
		key,
		now,
		owner,
		webhook,
		setClock(at: number) {
			clock = at;
		},
		async publish() {
			clock = Date.parse(publishedAt);
			const event: SignalEvent = {
				event_id: eventId,
				instrument_id: instrument.id,
				strategy_id: 'breakout_20',
				strategy_version: 'test',
				engine_version: 'test',
				data_revision: 'test',
				event_date: session,
				observed_date: session,
				observed_at: observedAt,
				direction: 'bull',
				score: 91,
				quality_flags: [],
				evidence_ids: []
			};
			const candidate: V03RankedCandidate = {
				market: 'JP',
				session,
				instrument_id: instrument.id,
				direction: 'bull',
				grade: 'S',
				score: 91,
				event_ids: [event.event_id],
				strategy_ids: ['breakout_20'],
				research_eligible: true,
				rank: 1
			};
			const run = await batch.enqueue({
				market: 'JP',
				sessionDate: session,
				inputCutoffAt: observedAt,
				inputManifestHash: 'a'.repeat(64),
				featureVersion: 'test',
				strategyVersion: 'test',
				eligibleInstrumentIds: [instrument.id]
			});
			const lease = await batch.claim(run.runKey);
			assert.ok(lease);
			assert.equal(
				(
					await batch.finish(run.runKey, lease.leaseToken, {
						completedInstrumentIds: [instrument.id],
						candidateCount: 1,
						result: {
							instruments: [instrument],
							benchmark: { ...instrument, id: 'jquants:TOPIX', symbol: 'TOPIX', asset: 'index' },
							exclusions: [],
							requestedInstrumentIds: [instrument.id],
							historyKey: 'synthetic',
							partitions: [],
							analysis: {
								market: 'JP',
								session,
								strategy_version: 'test',
								rankings: [candidate],
								events: [event],
								instruments: [
									{
										instrument_id: instrument.id,
										eligibility: { status: 'eligible', reason: null, median_turnover: 80000000 },
										snapshot: null,
										candidate,
										scores: {
											bull: {
												status: 'scored',
												score: 91,
												grade: 'S',
												groups: {
													trend: 25,
													momentum: 16,
													volume: 15,
													structure: 20,
													relative: 15
												},
												penalty: 0,
												missing: []
											},
											bear: {
												status: 'unscorable',
												score: null,
												grade: null,
												groups: null,
												penalty: null,
												missing: []
											}
										},
										ranks: { relative_strength_percentile: null, momentum_percentile: null }
									}
								]
							}
						}
					})
				)?.status,
				'complete'
			);
		}
	};
}

test('an absent binding or a different installed target cannot admit or send', async (t) => {
	const f = await fixture(t);
	await f.publish();
	const options = { key: f.key, origin, now: f.now };
	let attempts = 0;
	const binding: WatchlistWebhookBinding = {
		async fetch() {
			attempts++;
			throw new Error('Unexpected binding call');
		}
	};
	const wrongKey = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, [
		'decrypt'
	]);
	const unconfigured = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, { ...options, target });
	const wrongTarget = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, {
		...options,
		binding,
		key: wrongKey,
		target: 'different-receiver'
	});
	for (const alerts of [unconfigured, wrongTarget]) {
		const overview = await alerts.overview();
		assert.equal(overview.policy.configured, true);
		assert.equal(overview.canAdvance, false);
		assert.equal(await alerts.advance(), false);
		assert.deepEqual((await alerts.overview()).items, []);
	}
	assert.equal((await wrongTarget.overview()).policy.targetMatches, false);
	// Even matching nonsecret metadata cannot authorize a different encrypted destination.
	await f.db
		.prepare('UPDATE private_watchlist_webhook_policy SET target_id = ?')
		.bind('different-receiver')
		.run();
	const mismatchedCiphertext = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, {
		...options,
		binding,
		target: 'different-receiver'
	});
	assert.equal(await mismatchedCiphertext.advance(), false);
	assert.deepEqual((await mismatchedCiphertext.overview()).items, []);

	assert.equal(attempts, 0);
});

test('sends the signed canonical event once through the fixed binding and saves its exact receipt', async (t) => {
	const f = await fixture(t);
	await f.publish();
	let attempts = 0;
	let receipt: string | null = null;
	const hook = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		target,
		binding: {
			async fetch(request) {
				attempts++;
				assert.equal(request.url, WEBHOOK_RECEIVER_URL);
				assert.equal(request.method, 'POST');
				assert.equal(request.redirect, 'manual');
				const verified = await verifyWatchlistWebhook(request, {
					issuer: origin.origin,
					target,
					secret,
					now: f.now
				});
				assert.ok(verified);
				assert.equal(
					verified.eventId,
					createHash('sha256')
						.update(JSON.stringify([origin.origin, target, eventId]))
						.digest('hex')
				);
				assert.equal(verified.receipt, createHash('sha256').update(verified.body).digest('hex'));
				receipt = verified.receipt;
				return Response.json({ receipt });
			}
		}
	});
	const discord = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		fetchImpl: async () => Response.json({ id: '987654321012345678' })
	});
	assert.equal((await hook.overview()).canAdvance, true);
	await Promise.all([hook.advance(), hook.advance()]);
	assert.ok(receipt);
	const { items } = await hook.overview();
	assert.deepEqual(
		items.map(({ eventId, destination, attempts, status, remoteMessageId }) => [
			eventId,
			destination,
			attempts,
			status,
			remoteMessageId
		]),
		[[eventId, 'webhook', 1, 'delivered', receipt]]
	);
	assert.doesNotMatch(JSON.stringify(await hook.overview()), new RegExp(secret));
	assert.equal(await hook.advance(), false);
	assert.equal(attempts, 1);
	assert.equal(await discord.advance(), true);
	assert.equal((await discord.overview()).items[0].remoteMessageId, '987654321012345678');
});

test('honors explicit webhook throttling, then stops after an unverified acceptance', async (t) => {
	const f = await fixture(t);
	await f.publish();
	const retryAt = Date.parse(publishedAt) + 90_000;
	let calls = 0;
	const hook = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		target,
		binding: {
			async fetch() {
				if (++calls === 1)
					return new Response(null, {
						status: 429,
						headers: { 'retry-after': new Date(retryAt).toUTCString() }
					});
				return Response.json({ receipt: 'f'.repeat(64) });
			}
		}
	});
	assert.equal(await hook.advance(), true);
	assert.equal((await hook.overview()).policy.rateLimitedUntil, new Date(retryAt).toISOString());
	assert.equal(await hook.advance(), false);
	f.setClock(retryAt);
	assert.equal(await hook.advance(), true);
	assert.deepEqual(
		(await hook.overview()).items.map(({ status, attempts }) => [status, attempts]),
		[['uncertain', 2]]
	);
	assert.equal(await hook.advance(), false);
	assert.equal(calls, 2);
});

test('changing the installed receiver and rotating the saved key invalidates previous consent', async (t) => {
	const f = await fixture(t);
	const replacement = 'replacement-receiver';
	await f.webhook.saveDestination(
		{ target: replacement, secret: Buffer.alloc(32, 24).toString('base64url') },
		f.owner
	);
	await assert.rejects(f.webhook.configure(settings, f.owner, 1), {
		code: 'stale_destination',
		status: 409
	});
	await f.publish();
	let calls = 0;
	const alerts = new PrivateWatchlistWebhookAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		target: replacement,
		binding: {
			async fetch() {
				calls++;
				throw new Error('Unexpected binding call');
			}
		}
	});
	const status = await alerts.overview();
	assert.equal(status.policy.targetMatches, true);
	assert.equal(status.policy.enabled, false);
	assert.equal(status.policy.credentialVersion, 2);
	assert.equal(status.canAdvance, false);
	assert.equal(await alerts.advance(), false);
	assert.equal(calls, 0);
});
