import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Instrument, SignalEvent } from '@trendivis/contracts';
import type { V03RankedCandidate } from '@trendivis/core';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { PrivateWatchlistAlertStore } from '../../apps/web/src/lib/server/v03/private-watchlist-alert-store.ts';
import { PrivateWatchlistAlerts } from '../../apps/web/src/lib/server/v03/private-watchlist-alerts.ts';
import type { WatchlistAnalysisPublication } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

async function fixture(t: TestContext, { discord = false } = {}) {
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
	for (const file of [
		'002_analysis_batch',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'027_private_watchlist_outcomes',
		'049_private_watchlist_digests',
		'029_private_watchlist_alerts',
		'050_private_watchlist_mock_digest',
		'030_private_watchlist_mock_receipts',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		...(discord ? ['044_private_watchlist_discord', '051_private_watchlist_discord_digest'] : []),
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(new URL(`../../migrations/${file}.sql`, import.meta.url), 'utf8');
		await db.batch(
			(file === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((entry) => entry.trim())
				.map((entry) => db.prepare(entry))
		);
	}
	let clock = Date.parse('2026-09-17T09:00:00.000Z');
	let revision = 0;
	const now = () => clock;
	let beforeRead: (() => Promise<'corrupt' | void>) | undefined;
	const store = new PrivateWatchlistAlertStore(
		db,
		{
			async get(key) {
				if ((await beforeRead?.()) === 'corrupt') {
					return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
				}
				return bucket.get(key);
			},
			put: (key, data, options) => bucket.put(key, data, options)
		},
		{ now }
	);
	const batch = new AnalysisBatchStore<WatchlistAnalysisPublication>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now,
		publicationEvents: ({ analysis }) => analysis.events
	});
	const setClock = (date: string, time = '08:30') =>
		(clock = Date.parse(`${date}T${time}:00.000Z`));
	async function publish(
		date: string,
		{
			session = date,
			symbol = '72030',
			time = '08:30',
			score = 85,
			conflict = false,
			ranked = true,
			id = `${date}:${symbol}:${time}`
		}: {
			session?: string;
			symbol?: string;
			time?: string;
			score?: number;
			conflict?: boolean;
			ranked?: boolean;
			id?: string;
		} = {}
	) {
		setClock(date, time);
		const asOf = `${session}T08:05:00.000Z`;
		const instrument: Instrument = {
			id: `jquants:${symbol}`,
			provider: 'jquants',
			market: 'JP',
			symbol,
			name: 'Synthetic Japanese listing',
			currency: 'JPY',
			timezone: 'Asia/Tokyo',
			mic: 'XTKS',
			asset: 'stock'
		};
		const event: SignalEvent = {
			event_id: id,
			instrument_id: instrument.id,
			strategy_id: 'breakout_20',
			strategy_version: 'test-v1',
			engine_version: 'test',
			data_revision: 'test-revision',
			event_date: session,
			observed_date: session,
			observed_at: asOf,
			direction: 'bull',
			score,
			quality_flags: [],
			evidence_ids: []
		};
		const ranking: V03RankedCandidate = {
			market: 'JP',
			session,
			instrument_id: instrument.id,
			direction: conflict ? 'conflict' : 'bull',
			grade: score >= 90 ? 'S' : score >= 80 ? 'A' : 'B',
			score,
			event_ids: [event.event_id],
			strategy_ids: ['breakout_20'],
			research_eligible: !conflict,
			rank: 1
		};
		const run = await batch.enqueue({
			market: 'JP',
			sessionDate: session,
			inputManifestHash: (++revision).toString(16).padStart(64, '0'),
			inputCutoffAt: asOf,
			featureVersion: event.engine_version,
			strategyVersion: event.strategy_version,
			eligibleInstrumentIds: [instrument.id]
		});
		const lease = await batch.claim(run.runKey);
		assert.ok(lease);
		assert.equal(
			(
				await batch.finish(run.runKey, lease.leaseToken, {
					completedInstrumentIds: [instrument.id],
					candidateCount: ranked ? 1 : 0,
					result: {
						instruments: [instrument],
						benchmark: { ...instrument, id: 'jquants:TOPIX', symbol: 'TOPIX', asset: 'index' },
						exclusions: [],
						requestedInstrumentIds: [instrument.id],
						historyKey: 'synthetic-history',
						partitions: [],
						analysis: {
							market: 'JP',
							session,
							strategy_version: event.strategy_version,
							rankings: ranked ? [ranking] : [],
							events: [event],
							instruments: [
								{
									instrument_id: instrument.id,
									eligibility: { status: 'eligible', reason: null, median_turnover: 80000000 },
									snapshot: null,
									candidate: ranked || conflict ? ranking : null,
									scores: {
										bull: {
											status: 'scored',
											score,
											grade: ranking.grade,
											groups: { trend: 18, momentum: 9, volume: 20, structure: 20, relative: 15 },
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
		return run;
	}
	return {
		db,
		bucket,
		now,
		store,
		alerts: new PrivateWatchlistAlerts(db, bucket, { now }),
		setClock,
		publish,
		onRead: (handler?: () => Promise<'corrupt' | void>) => (beforeRead = handler)
	};
}

test('admission defaults off, uses a new activation, serializes duplicates and retains the daily cap after disable', async (t) => {
	const { store, setClock, publish } = await fixture(t);
	assert.equal((await store.policy()).enabled, false);
	await publish('2026-09-17');
	assert.equal(await store.admitNext(), false);
	setClock('2026-09-17', '09:00');
	await store.setEnabled(true, 1);
	assert.equal(await store.admitNext(), false);
	await publish('2026-09-18');
	assert.deepEqual((await Promise.all([store.admitNext(), store.admitNext()])).sort(), [
		false,
		true
	]);
	const pending = (await store.list()).items[0];
	assert.equal(pending.status, 'pending');
	assert.deepEqual(pending.payload?.coverage, { included: 1, requested: 1 });
	assert.equal(pending.payload?.score, 85);
	await store.setEnabled(false);
	assert.equal((await store.list()).items[0].reason, 'disabled');
	await publish('2026-09-18', { symbol: '83060', time: '09:15' });
	assert.equal(await store.admitNext(), false);
	setClock('2026-09-18', '09:20');
	await store.setEnabled(true);
	assert.equal(await store.admitNext(), false);
	await publish('2026-09-18', { symbol: '65010', time: '09:30' });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'daily_limit');
});

test('advancing an eligible first publication admits and records one grounded mock receipt', async (t) => {
	const { db, alerts, publish } = await fixture(t);
	await alerts.setEnabled(true);
	const date = '2026-09-18';
	const id = 'strong-first-publication';
	const run = await publish(date, { id });
	assert.equal(await alerts.advance(), true);
	const { items } = await alerts.overview();
	assert.equal(items.length, 1);
	assert.equal(items[0].eventId, id);
	assert.equal(items[0].firstRunKey, run.runKey);
	assert.equal(items[0].status, 'delivered');
	const receipt = await db
		.prepare('SELECT attempt, message_json FROM private_watchlist_mock_receipts WHERE alert_id = ?')
		.bind(items[0].id)
		.first<{ attempt: number; message_json: string }>();
	assert.ok(receipt);
	assert.equal(receipt.attempt, 1);
	const message = JSON.parse(receipt.message_json);
	assert.deepEqual(message.allowed_mentions, { parse: [] });
	assert.equal(message.embeds[0].title, '72030 · JP · bull');
	assert.deepEqual(
		message.embeds[0].fields.filter(({ name }: { name: string }) =>
			['Score', 'trend', 'momentum', 'volume'].includes(name)
		),
		[
			{ name: 'Score', value: '85/100 · A · Rank 1' },
			{ name: 'trend', value: '18 points' },
			{ name: 'momentum', value: '9 points' },
			{ name: 'volume', value: '20 points' }
		]
	);
	assert.equal(await alerts.advance(), false);
	await publish(date, { id, time: '09:00', score: 95 });
	assert.equal(await alerts.advance(), false);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS count FROM private_watchlist_mock_receipts')
			.first('count'),
		1
	);
});

test('rejects stale and weak/conflicting publications and admits at the fifth JP session', async (t) => {
	const { store, setClock, publish } = await fixture(t);
	await store.setEnabled(true);
	await publish('2026-09-18');
	assert.equal(await store.admitNext(), true);
	await publish('2026-09-24');
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'cooldown');
	await publish('2026-09-28', { conflict: true });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'conflict');
	await publish('2026-09-29', { score: 75 });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'not_strong');
	await publish('2026-09-30');
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].status, 'pending');
	await publish('2026-10-01', { session: '2026-09-25', symbol: '83060' });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'stale');
	await publish('2026-10-02', { symbol: '83060' });
	setClock('2026-10-03', '08:30');
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'stale');
});

test('a newer same-session pointer fences a pending admission and preserves first publication order', async (t) => {
	const { store, publish, onRead } = await fixture(t);
	await store.setEnabled(true);
	const first = await publish('2026-09-18');
	let enter!: () => void;
	const entered = new Promise<void>((resolve) => (enter = resolve));
	let release!: () => void;
	const allowRead = new Promise<void>((resolve) => (release = resolve));
	onRead(() => {
		enter();
		return allowRead;
	});
	const admitting = store.admitNext();
	await entered;
	const revised = await publish('2026-09-18', { time: '09:00' });
	release();
	assert.equal(await admitting, false);
	onRead();
	assert.equal(await store.admitNext(), true);
	assert.equal(await store.admitNext(), true);
	assert.deepEqual(
		(await store.list()).items.map(({ firstRunKey, status, reason }) => [
			firstRunKey,
			status,
			reason
		]),
		[
			[revised.runKey, 'pending', null],
			[first.runKey, 'suppressed', 'stale']
		]
	);
});

test('retries a transport error and records irrecoverable snapshot damage without blocking a later publication', async (t) => {
	const { store, publish, onRead } = await fixture(t);
	await store.setEnabled(true);
	await publish('2026-09-18');
	onRead(async () => {
		throw new Error('Temporary R2 failure');
	});
	await assert.rejects(store.admitNext(), /Temporary R2 failure/);
	assert.deepEqual((await store.list()).items, []);
	onRead(async () => 'corrupt');
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'publication_unavailable');
	onRead();
	await publish('2026-09-18', { time: '09:00' });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].status, 'pending');
});

test('distinguishes an unranked signal, a conflict, and changed first-publication evidence', async (t) => {
	const { db, store, publish } = await fixture(t);
	await store.setEnabled(true);
	const date = '2026-09-18';
	await publish(date, { ranked: false, id: 'without-ranking' });
	assert.equal(await store.admitNext(), true);
	await publish(date, { ranked: false, conflict: true, time: '08:45', id: 'unranked-conflict' });
	assert.equal(await store.admitNext(), true);
	await publish(date, { time: '09:00', id: 'changed-evidence' });
	await db
		.prepare(
			"UPDATE private_watchlist_signals SET event_json = json_set(event_json, '$.score', 90) WHERE event_id = ?"
		)
		.bind('changed-evidence')
		.run();
	assert.equal(await store.admitNext(), true);
	assert.deepEqual(
		(await store.list()).items.map(({ eventId, reason, payload }) => ({
			eventId,
			reason,
			payload
		})),
		[
			{ eventId: 'changed-evidence', reason: 'publication_unavailable', payload: null },
			{ eventId: 'unranked-conflict', reason: 'conflict', payload: null },
			{ eventId: 'without-ranking', reason: 'not_ranked', payload: null }
		]
	);
});

test('suppresses a legacy reference missing snapshot metadata without blocking the journal', async (t) => {
	const { db, store, publish, onRead } = await fixture(t);
	await store.setEnabled(true);
	const run = await publish('2026-09-18');
	await db
		.prepare(
			'UPDATE analysis_runs SET snapshot_key = NULL, snapshot_sha256 = NULL WHERE run_key = ?'
		)
		.bind(run.runKey)
		.run();
	onRead(async () => {
		throw new Error('Missing snapshot metadata must be handled before reading R2');
	});
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'publication_unavailable');
	onRead();
	await publish('2026-09-18', { time: '09:00' });
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].status, 'pending');
});

test('binds the daily cap and journal timestamps to the admission tick across JST midnight', async (t) => {
	const { db, store, publish, onRead, setClock } = await fixture(t);
	await store.setEnabled(true, 1);
	const date = '2026-09-18';
	await publish(date);
	assert.equal(await store.admitNext(), true);
	await publish(date, { symbol: '65010', time: '14:59' });
	onRead(async () => {
		setClock(date, '15:00');
	});
	assert.equal(await store.admitNext(), true);
	const { items } = await store.list();
	assert.equal(items[0].status, 'pending');
	assert.equal(items[0].createdAt, `${date}T15:00:00.000Z`);
	assert.equal(items[0].availableAt, items[0].createdAt);
	assert.equal(
		await db
			.prepare('SELECT admission_day FROM private_watchlist_alerts WHERE id = ?')
			.bind(items[0].id)
			.first<string>('admission_day'),
		'2026-09-19'
	);
});

test('records stale when the freshness window closes during a publication read', async (t) => {
	const { store, publish, onRead, setClock } = await fixture(t);
	await store.setEnabled(true);
	await publish('2026-09-18');
	onRead(async () => {
		setClock('2026-09-19');
	});
	assert.equal(await store.admitNext(), true);
	const [alert] = (await store.list()).items;
	assert.equal(alert.reason, 'stale');
	assert.equal(alert.admitted, false);
	assert.equal(alert.createdAt, '2026-09-19T08:30:00.000Z');
});

test('Discord settings cannot enable the separate mock policy', async (t) => {
	const { db, bucket, now, store } = await fixture(t);
	const live = new PrivateWatchlistAlertStore(db, bucket, { now, destination: 'discord' });
	await assert.rejects(live.setEnabled(true), { code: 'alert_settings' });
	assert.equal((await store.policy()).enabled, false);
});

test('keeps Discord admission activation, daily limit, deduplication and journal separate from mock alerts', async (t) => {
	const { db, bucket, now, store, setClock, publish } = await fixture(t, { discord: true });
	const live = new PrivateWatchlistAlertStore(db, bucket, { now, destination: 'discord' });
	assert.equal((await live.policy()).enabled, false);
	await store.setEnabled(true, 2);
	await publish('2026-09-18', { id: 'mock-before-live-activation' });
	assert.equal(await live.admitNext(), false);
	assert.equal(await store.admitNext(), true);

	setClock('2026-09-18', '08:45');
	await db
		.prepare(
			`UPDATE private_watchlist_discord_policy SET enabled = 1, sharing_allowed = 1,
			activated_at = ?1, daily_limit = 1, revision = revision + 1,
			format_version = 1, nonce = zeroblob(12), ciphertext = zeroblob(32) WHERE id = 1`
		)
		.bind(new Date(now()).toISOString())
		.run();
	assert.equal((await live.policy()).enabled, true);
	assert.equal(await live.admitNext(), false);
	await publish('2026-09-18', { id: 'live-and-mock', symbol: '83060', time: '09:00' });
	assert.deepEqual((await Promise.all([live.admitNext(), live.admitNext()])).sort(), [false, true]);
	assert.equal(await store.admitNext(), true);
	const liveAlert = (await live.list()).items[0];
	assert.equal(liveAlert.eventId, 'live-and-mock');
	assert.equal(liveAlert.status, 'pending');
	assert.equal(liveAlert.destination, 'discord');
	assert.equal(liveAlert.remoteMessageId, null);
	assert.equal(Object.hasOwn((await store.list()).items[0], 'remoteMessageId'), false);

	await publish('2026-09-18', { id: 'live-over-cap', symbol: '65010', time: '09:15' });
	assert.equal(await live.admitNext(), true);
	assert.equal((await live.list()).items[0].reason, 'daily_limit');
	assert.equal(await store.admitNext(), true);
	assert.equal((await store.list()).items[0].reason, 'daily_limit');
	await store.setEnabled(false);
	assert.equal((await live.list()).items[1].status, 'pending');
	assert.equal((await store.list()).items[1].reason, 'disabled');
	const messageId = '123456789012345678';
	await db
		.prepare(
			`UPDATE private_watchlist_discord_alerts SET status = 'delivered', delivered_at = ?1,
			remote_message_id = ?2 WHERE id = ?3`
		)
		.bind(new Date(now()).toISOString(), messageId, liveAlert.id)
		.run();
	assert.equal((await live.list()).items[1].remoteMessageId, messageId);
});
