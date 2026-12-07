import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Instrument, SignalEvent } from '@trendivis/contracts';
import type { V03RankedCandidate } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { DiscordAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-configuration.ts';
import { PrivateWatchlistDiscordAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-alerts.ts';
import { TelegramAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-telegram-configuration.ts';
import { PrivateWatchlistTelegramAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-telegram-alerts.ts';
import type { WatchlistAnalysisPublication } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const session = '2026-08-24';
const observedAt = `${session}T08:05:00.000Z`;
const publishedAt = `${session}T11:00:00.000Z`;
const origin = new URL('https://installation.invalid');
const botToken = '123456789:telegram_test_token';
const chatId = '-1001234567890';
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
		'045_private_watchlist_telegram',
		'052_private_watchlist_telegram_digest',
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
	const telegram = new TelegramAlertConfiguration(db, key, now);
	await telegram.saveDestination({ botToken, chatId }, owner);
	await telegram.configure(settings, owner, 1);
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
		telegram,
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

test('shares real admission while Telegram rate limits and receipts stay separate from Discord', async (t) => {
	const f = await fixture(t);
	await f.publish();
	let telegramCalls = 0;
	const telegram = new PrivateWatchlistTelegramAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		fetchImpl: async (url) => {
			assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
			if (++telegramCalls === 1) {
				await f.telegram.configure({ ...settings, dailyLimit: 7 }, f.owner, 1);
				return Response.json(
					{ ok: false, error_code: 429, parameters: { retry_after: 90 } },
					{ status: 429 }
				);
			}
			return Response.json({ ok: true, result: { message_id: 12, chat: { id: Number(chatId) } } });
		}
	});
	let discordCalls = 0;
	const discord = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		fetchImpl: async (url) => {
			assert.equal(new URL(String(url)).hostname, 'discord.com');
			discordCalls++;
			return Response.json({ id: '987654321012345678' });
		}
	});
	assert.equal(await telegram.advance(), true);
	assert.deepEqual(
		(await telegram.overview()).items.map(({ eventId, destination, status, reason }) => [
			eventId,
			destination,
			status,
			reason
		]),
		[['one-first-publication', 'telegram', 'pending', 'delivery_retry']]
	);
	assert.equal((await telegram.overview()).policy.rateLimitedUntil, `${session}T11:01:30.000Z`);
	assert.deepEqual((await discord.overview()).items, []);
	assert.equal(await discord.advance(), true);
	assert.equal((await discord.overview()).items[0].remoteMessageId, '987654321012345678');
	assert.equal((await discord.overview()).policy.rateLimitedUntil, null);
	assert.equal(await telegram.advance(), false);
	f.setClock(Date.parse(publishedAt) + 90_000);
	await Promise.all([telegram.advance(), telegram.advance()]);
	const { items } = await telegram.overview();
	assert.deepEqual(
		items.map(({ status, attempts, remoteMessageId }) => [status, attempts, remoteMessageId]),
		[['delivered', 2, '12']]
	);
	await assert.rejects(telegram.overview(btoa('discord:1')), { code: 'alert_cursor' });
	assert.deepEqual((await telegram.overview(btoa('telegram:9007199254740991'))).items, items);
	assert.deepEqual((await telegram.overview(btoa('telegram:1'))).items, []);
	assert.equal(await telegram.advance(), false);
	assert.equal(telegramCalls, 2);
	assert.equal(discordCalls, 1);
});

test('a Telegram rate limit from an in-flight send cannot throttle a replacement destination', async (t) => {
	const f = await fixture(t);
	await f.publish();
	let calls = 0;
	const telegram = new PrivateWatchlistTelegramAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		fetchImpl: async () => {
			calls++;
			await f.telegram.saveDestination({ botToken, chatId: '-1001234567891' }, f.owner);
			await f.telegram.configure(settings, f.owner, 2);
			return Response.json(
				{ ok: false, error_code: 429, parameters: { retry_after: 90 } },
				{ status: 429 }
			);
		}
	});
	assert.equal(await telegram.advance(), true);
	const { policy, items } = await telegram.overview();
	assert.equal(policy.rateLimitedUntil, null);
	assert.equal(policy.enabled, true);
	assert.deepEqual(
		items.map(({ status, reason }) => [status, reason]),
		[['suppressed', 'disabled']]
	);
	assert.equal(await telegram.advance(), false);
	assert.equal(calls, 1);
});

test('a stale consent cannot start the replacement destination for a fresh publication', async (t) => {
	const f = await fixture(t);
	const expected = (await f.telegram.status()).credentialVersion;
	await f.telegram.saveDestination({ botToken, chatId: '-1001234567891' }, f.owner);
	await assert.rejects(f.telegram.configure(settings, f.owner, expected), {
		code: 'stale_destination',
		status: 409
	});
	await f.publish();
	let sends = 0;
	const telegram = new PrivateWatchlistTelegramAlerts(f.db, f.bucket, {
		key: f.key,
		origin,
		now: f.now,
		fetchImpl: async () => {
			sends++;
			return Response.json({ ok: true, result: { message_id: 12, chat: { id: -1001234567891 } } });
		}
	});
	assert.equal(await telegram.advance(), false);
	const { policy, items } = await telegram.overview();
	assert.equal(policy.enabled, false);
	assert.equal(policy.sharingAllowed, false);
	assert.equal(policy.credentialVersion, expected + 1);
	assert.deepEqual(items, []);
	assert.equal(sends, 0);
});
