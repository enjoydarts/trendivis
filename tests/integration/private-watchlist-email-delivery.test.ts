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
import { EmailAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-email-configuration.ts';
import { PrivateWatchlistEmailAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-email-alerts.ts';
import type { WatchlistEmailBinding } from '../../apps/web/src/lib/server/v03/private-watchlist-email-transport.ts';
import type { WatchlistAnalysisPublication } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const session = '2026-08-24';
const observedAt = `${session}T08:05:00.000Z`;
const publishedAt = `${session}T11:00:00.000Z`;
const origin = new URL('https://installation.invalid');
const from = 'alerts@installation.invalid';
const to = 'owner@recipient.invalid';
const receiptId = '<synthetic@sender.invalid>';
const receiptHash = createHash('sha256').update(receiptId).digest('hex');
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
		'047_private_watchlist_email_alerts',
		'053_private_watchlist_email_digest',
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
	const email = new EmailAlertConfiguration(db, key, now);
	await email.saveDestination({ from, to }, owner);
	await email.configure(settings, owner, 1);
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
		email,
		setClock(at: number) {
			clock = at;
		},
		async publish() {
			clock = Date.parse(publishedAt);
			const event: SignalEvent = {
				event_id: 'one-first-publication',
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

test('email requires a send binding, and records one hashed receipt independently of Discord', async (t) => {
	const f = await fixture(t);
	await f.publish();
	const options = { key: f.key, origin, now: f.now };
	for (const binding of [undefined, null, { send: null } as unknown as WatchlistEmailBinding]) {
		const unavailable = new PrivateWatchlistEmailAlerts(f.db, f.bucket, { ...options, binding });
		const { policy, canAdvance } = await unavailable.overview();
		assert.equal(policy.configured, true);
		assert.equal(policy.enabled, true);
		assert.equal(canAdvance, false);
		assert.equal(await unavailable.advance(), false);
		assert.deepEqual((await unavailable.overview()).items, []);
	}
	const discord = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		...options,
		fetchImpl: async () => Response.json({ id: '987654321012345678' })
	});
	assert.equal(await discord.advance(), true);
	let sends = 0;
	const email = new PrivateWatchlistEmailAlerts(f.db, f.bucket, {
		...options,
		binding: {
			async send() {
				sends++;
				return { messageId: receiptId };
			}
		}
	});
	assert.equal((await email.overview()).canAdvance, true);
	await Promise.all([email.advance(), email.advance()]);
	const { items } = await email.overview();
	assert.deepEqual(
		items.map(({ eventId, destination, status, attempts, remoteMessageId }) => [
			eventId,
			destination,
			status,
			attempts,
			remoteMessageId
		]),
		[['one-first-publication', 'email', 'delivered', 1, receiptHash]]
	);
	const history = JSON.stringify(items);
	for (const secret of [from, to, receiptId]) assert.ok(!history.includes(secret));
	assert.equal((await discord.overview()).items[0].remoteMessageId, '987654321012345678');
	await assert.rejects(email.overview(btoa('discord:1')), {
		code: 'alert_cursor',
		message: /Email/
	});
	assert.deepEqual((await email.overview(btoa('email:1'))).items, []);
	assert.equal(await email.advance(), false);
	assert.equal(sends, 1);
});

test('a receipt from email sending before recipient replacement stays saved without repeating delivery', async (t) => {
	const f = await fixture(t);
	await f.publish();
	let entered!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const acknowledged = new Promise<void>((resolve) => {
		release = resolve;
	});
	let sends = 0;
	const email = new PrivateWatchlistEmailAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		binding: {
			async send() {
				sends++;
				entered();
				await acknowledged;
				return { messageId: receiptId };
			}
		}
	});
	const delivery = email.advance();
	await Promise.race([started, delivery.then(() => assert.fail('Email send did not start'))]);
	try {
		await f.email.saveDestination({ from, to: 'replacement@recipient.invalid' }, f.owner);
		assert.equal(await email.advance(), false);
	} finally {
		release();
	}
	assert.equal(await delivery, true);
	const { policy, items } = await email.overview();
	assert.equal(policy.enabled, false);
	assert.equal(policy.credentialVersion, 2);
	assert.deepEqual(
		items.map(({ status, attempts, remoteMessageId }) => [status, attempts, remoteMessageId]),
		[['delivered', 1, receiptHash]]
	);
	assert.equal(await email.advance(), false);
	assert.equal(sends, 1);
});

test('an expired started email becomes uncertain while its send binding is removed', async (t) => {
	const f = await fixture(t);
	await f.publish();
	let entered!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const acknowledged = new Promise<void>((resolve) => {
		release = resolve;
	});
	let sends = 0;
	const email = new PrivateWatchlistEmailAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		binding: {
			async send() {
				sends++;
				entered();
				await acknowledged;
				return { messageId: receiptId };
			}
		}
	});
	const delivery = email.advance();
	await Promise.race([started, delivery.then(() => assert.fail('Email send did not start'))]);
	try {
		f.setClock(Date.parse(publishedAt) + 121_000);
		const wrongKey = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, [
			'decrypt'
		]);
		const unavailable = new PrivateWatchlistEmailAlerts(f.db, f.bucket, {
			key: wrongKey,
			origin,
			now: f.now
		});
		assert.equal((await unavailable.overview()).canAdvance, false);
		assert.equal((await unavailable.overview()).items[0].status, 'leased');
		assert.equal(await unavailable.advance(), true);
		assert.deepEqual(
			(await unavailable.overview()).items.map(({ status, reason, attempts }) => [
				status,
				reason,
				attempts
			]),
			[['uncertain', 'delivery_uncertain', 1]]
		);
		assert.equal(await unavailable.advance(), false);
	} finally {
		release();
		await delivery;
	}
	assert.equal(await email.advance(), false);
	assert.equal((await email.overview()).items[0].remoteMessageId, null);
	assert.equal(sends, 1);
});
