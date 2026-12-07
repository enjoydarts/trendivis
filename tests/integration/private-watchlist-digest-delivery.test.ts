import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Instrument, SignalEvent } from '@trendivis/contracts';
import type { V03RankedCandidate } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { PrivateWatchlistAlertStore } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import { PrivateWatchlistAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-alerts.ts';
import { DiscordAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-configuration.ts';
import { PrivateWatchlistDiscordAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-alerts.ts';
import type { WatchlistAnalysisPublication } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const session = '2026-08-24';
const asOf = `${session}T08:05:00.000Z`;
const publishedAt = `${session}T11:00:00.000Z`;
const slot = `${session}T12:00:00.000Z`;
const ownerOrigin = new URL('https://installation.invalid');
const webhook = 'https://discord.com/api/webhooks/123456789012345678/synthetic-digest-token';
const receipt = '987654321012345678';
const policy = {
	enabled: true,
	sharingAllowed: true,
	dailyLimit: 10,
	cadence: 'daily_digest'
} as const;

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
		'029_private_watchlist_alerts',
		'030_private_watchlist_mock_receipts',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts',
		'044_private_watchlist_discord',
		'049_private_watchlist_digests',
		'050_private_watchlist_mock_digest',
		'051_private_watchlist_discord_digest',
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
	let serial = 0;
	const now = () => clock;
	const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(33), 'AES-GCM', false, [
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
			.bind(owner.tokenHash, owner.issuedAt, owner.issuedAt + 1800000)
	]);
	const discord = new DiscordAlertConfiguration(db, key, now);
	await discord.saveWebhook(webhook, owner);
	await discord.configure(policy, owner, 1);
	const mockStore = new PrivateWatchlistAlertStore(db, bucket, { now });
	await mockStore.setEnabled(true, 10, 'daily_digest');
	const discordStore = new PrivateWatchlistAlertStore(db, bucket, { now, destination: 'discord' });
	const batch = new AnalysisBatchStore<WatchlistAnalysisPublication>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now,
		publicationEvents: ({ analysis }) => analysis.events
	});
	return {
		db,
		bucket,
		now,
		key,
		owner,
		discord,
		mockStore,
		discordStore,
		setClock(at: string) {
			clock = Date.parse(at);
		},
		async publish(count: number, actual = publishedAt) {
			clock = Date.parse(actual);
			const sequence = ++serial;
			const stocks = Array.from({ length: count }, (_, index) => {
				const symbol = `${10000 + index}`;
				const instrument: Instrument = {
					id: `jquants:${symbol}`,
					provider: 'jquants',
					market: 'JP',
					symbol,
					name: 'Synthetic listing',
					currency: 'JPY',
					timezone: 'Asia/Tokyo',
					mic: 'XTKS',
					asset: 'stock'
				};
				const event: SignalEvent = {
					event_id: `${sequence}:event:${symbol}`,
					instrument_id: instrument.id,
					strategy_id: 'breakout_20',
					strategy_version: 'test',
					engine_version: 'test',
					data_revision: 'test',
					event_date: session,
					observed_date: session,
					observed_at: asOf,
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
					rank: index + 1
				};
				return { instrument, event, candidate };
			});
			const ids = stocks.map(({ instrument }) => instrument.id);
			const run = await batch.enqueue({
				market: 'JP',
				sessionDate: session,
				inputCutoffAt: asOf,
				inputManifestHash: sequence.toString(16).padStart(64, '0'),
				featureVersion: 'test',
				strategyVersion: 'test',
				eligibleInstrumentIds: ids
			});
			const lease = await batch.claim(run.runKey);
			assert.ok(lease);
			assert.equal(
				(
					await batch.finish(run.runKey, lease.leaseToken, {
						completedInstrumentIds: ids,
						candidateCount: stocks.length,
						result: {
							instruments: stocks.map(({ instrument }) => instrument),
							benchmark: {
								...stocks[0].instrument,
								id: 'jquants:TOPIX',
								symbol: 'TOPIX',
								asset: 'index'
							},
							exclusions: [],
							requestedInstrumentIds: ids,
							historyKey: 'synthetic',
							partitions: [],
							analysis: {
								market: 'JP',
								session,
								strategy_version: 'test',
								rankings: stocks.map(({ candidate }) => candidate),
								events: stocks.map(({ event }) => event),
								instruments: stocks.map(({ instrument, candidate }) => ({
									instrument_id: instrument.id,
									eligibility: { status: 'eligible', reason: null, median_turnover: 80000000 },
									snapshot: null,
									candidate,
									scores: {
										bull: {
											status: 'scored',
											score: 91,
											grade: 'S',
											groups: { trend: 25, momentum: 16, volume: 15, structure: 20, relative: 15 },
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
								}))
							}
						}
					})
				)?.status,
				'complete'
			);
		}
	};
}

test('mock and native delivery seal ordered members once and send one bounded envelope each', async (t) => {
	const f = await fixture(t);
	await f.publish(6);
	const mockBodies: unknown[] = [];
	const discordBodies: unknown[] = [];
	const mock = new PrivateWatchlistAlerts(f.db, f.bucket, {
		now: f.now,
		sendMock: async (message) => {
			mockBodies.push(message);
		}
	});
	const native = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin: ownerOrigin,
		now: f.now,
		fetchImpl: async (_url, options) => {
			discordBodies.push(JSON.parse(String(options?.body)));
			return Response.json({ id: receipt });
		}
	});
	for (let i = 0; i < 6; i++) {
		assert.equal(await mock.advance(), true);
		assert.equal(await native.advance(), true);
	}
	assert.deepEqual([mockBodies, discordBodies], [[], []]);
	f.setClock(slot);
	await Promise.all([mock.advance(), mock.advance(), native.advance(), native.advance()]);
	assert.equal(mockBodies.length, 1);
	assert.equal(discordBodies.length, 1);
	for (const [table, destination] of [
		['private_watchlist_alerts', 'discord_mock'],
		['private_watchlist_discord_alerts', 'discord']
	] as const) {
		const batch = await f.db
			.prepare(
				`SELECT id, status, attempts, payload_json, remote_message_id AS receipt
			FROM private_watchlist_digest_batches WHERE destination = ?`
			)
			.bind(destination)
			.first<{
				id: number;
				status: string;
				attempts: number;
				payload_json: string;
				receipt: string;
			}>();
		assert.equal(batch?.status, 'delivered');
		assert.equal(batch.attempts, 1);
		assert.match(
			batch.receipt,
			destination === 'discord' ? new RegExp(`^${receipt}$`) : /^[a-f0-9]{64}$/
		);
		const payload = JSON.parse(batch.payload_json);
		assert.equal(payload.kind, 'daily_digest');
		assert.equal(payload.count, 6);
		assert.deepEqual(
			payload.highlights.map(({ symbol }: { symbol: string }) => symbol),
			['10000', '10001', '10002', '10003', '10004']
		);
		assert.equal(
			await f.db
				.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE digest_id = ? AND status = 'delivered'`)
				.bind(batch.id)
				.first('n'),
			6
		);
	}
	assert.equal(await mock.advance(), false);
	assert.equal(await native.advance(), false);
	assert.equal((await native.digestOverview()).items.length, 1);
	await assert.rejects(native.digestOverview(btoa('digest:discord_mock:1')), {
		code: 'alert_cursor'
	});
});

test('a native digest definitively throttled can retry once with frozen bytes, but unknown acceptance is terminal', async (t) => {
	const f = await fixture(t);
	await f.publish(2);
	assert.equal(await f.discordStore.admitNext(), true);
	assert.equal(await f.discordStore.admitNext(), true);
	const sent: string[] = [];
	const native = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin: ownerOrigin,
		now: f.now,
		fetchImpl: async (_url, options) => {
			sent.push(String(options?.body));
			if (sent.length === 1)
				return new Response(null, { status: 429, headers: { 'retry-after': '90' } });
			return Response.json({});
		}
	});
	f.setClock(slot);
	assert.equal(await native.advance(), true);
	assert.equal(await native.advance(), false);
	assert.equal((await native.overview()).policy.rateLimitedUntil, `${session}T12:01:30.000Z`);
	f.setClock(`${session}T12:01:30.000Z`);
	assert.equal(await native.advance(), true);
	assert.equal(sent[1], sent[0]);
	assert.equal((await native.digestOverview()).items[0].status, 'uncertain');
	assert.deepEqual(
		(await native.overview()).items.map(({ status, attempts, reason }) => [
			status,
			attempts,
			reason
		]),
		[
			['uncertain', 2, 'delivery_uncertain'],
			['uncertain', 2, 'delivery_uncertain']
		]
	);
	assert.equal(await native.advance(), false);
	assert.equal(sent.length, 2);
});

test('switching away from digest and back invalidates its previous activation before any further send', async (t) => {
	const f = await fixture(t);
	await f.publish(1);
	assert.equal(await f.discordStore.admitNext(), true);
	let calls = 0;
	const native = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin: ownerOrigin,
		now: f.now,
		fetchImpl: async () => {
			calls++;
			return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
		}
	});
	f.setClock(slot);
	assert.equal(await native.advance(), true);
	assert.equal((await native.digestOverview()).items[0].status, 'pending');
	const original = await f.discord.status();
	f.setClock(`${session}T12:00:01.000Z`);
	await f.discord.configure({ ...policy, cadence: 'immediate' }, f.owner, 1);
	f.setClock(`${session}T12:00:02.000Z`);
	await f.discord.configure(policy, f.owner, 1);
	assert.notEqual((await f.discord.status()).activatedAt, original.activatedAt);
	f.setClock(`${session}T12:01:00.000Z`);
	assert.equal(await native.advance(), true);
	assert.deepEqual(
		(await native.digestOverview()).items.map(({ status, reason }) => [status, reason]),
		[['suppressed', 'disabled']]
	);
	assert.deepEqual(
		(await native.overview()).items.map(({ status, reason }) => [status, reason]),
		[['suppressed', 'disabled']]
	);
	assert.equal(calls, 1);
});

test('after the JST slot closes no new digest is created and stale, ungrouped work is suppressed', async (t) => {
	const f = await fixture(t);
	await f.publish(1);
	assert.equal(await f.mockStore.admitNext(), true);
	let calls = 0;
	const mock = new PrivateWatchlistAlerts(f.db, f.bucket, {
		now: f.now,
		sendMock: async () => {
			calls++;
		}
	});
	f.setClock(`${session}T13:00:00.000Z`);
	assert.equal(await mock.advance(), true);
	assert.deepEqual((await mock.digestOverview()).items, []);
	assert.deepEqual(
		(await mock.overview()).items.map(({ status, reason }) => [status, reason]),
		[['suppressed', 'stale']]
	);
	assert.equal(calls, 0);
});

test('expired started digest still settles uncertain without a key and a late receipt cannot revive it', async (t) => {
	const f = await fixture(t);
	await f.publish(1);
	assert.equal(await f.discordStore.admitNext(), true);
	let entered!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const accepted = new Promise<void>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	const native = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin: ownerOrigin,
		now: f.now,
		fetchImpl: async () => {
			calls++;
			entered();
			await accepted;
			return Response.json({ id: receipt });
		}
	});
	f.setClock(slot);
	const delivering = native.advance();
	await Promise.race([started, delivering.then(() => assert.fail('Digest did not start'))]);
	try {
		const disabledTransport = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
			key: null,
			origin: ownerOrigin,
			now: f.now
		});
		f.setClock(`${session}T12:02:01.000Z`);
		assert.equal(await disabledTransport.advance(), true);
		assert.equal((await disabledTransport.digestOverview()).items[0].status, 'uncertain');
		assert.equal((await disabledTransport.overview()).items[0].status, 'uncertain');
	} finally {
		release();
		await delivering;
	}
	assert.equal((await native.digestOverview()).items[0].status, 'uncertain');
	assert.equal(await native.advance(), false);
	assert.equal(calls, 1);
});

test('a superseding publication invalidates the frozen digest before a definitive retry', async (t) => {
	const f = await fixture(t);
	await f.publish(2);
	assert.equal(await f.discordStore.admitNext(), true);
	assert.equal(await f.discordStore.admitNext(), true);
	let calls = 0;
	const native = new PrivateWatchlistDiscordAlerts(f.db, f.bucket, {
		key: f.key,
		origin: ownerOrigin,
		now: f.now,
		fetchImpl: async () => {
			calls++;
			return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
		}
	});
	f.setClock(slot);
	assert.equal(await native.advance(), true);
	const { items: pending } = await native.digestOverview();
	assert.equal(pending[0].status, 'pending');
	await f.publish(1, `${session}T12:00:30.000Z`);
	f.setClock(`${session}T12:01:00.000Z`);
	assert.equal(await native.advance(), true);
	assert.deepEqual(
		(await native.digestOverview()).items.map(({ status, reason }) => [status, reason]),
		[['suppressed', 'stale']]
	);
	assert.deepEqual(
		(await native.overview()).items
			.filter(({ eventId }) => eventId.startsWith('1:'))
			.map(({ status, reason }) => [status, reason]),
		[
			['suppressed', 'stale'],
			['suppressed', 'stale']
		]
	);
	assert.equal(calls, 1);
});
