import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { SignalEvent } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	MockAlertDeliveryFailure,
	PrivateWatchlistAlerts
} from '../../apps/web/src/lib/server/v03/private-watchlist-alerts.ts';

const session = '2026-08-24';
const publishedAt = `${session}T11:00:00.000Z`;
const asOf = `${session}T08:05:00.000Z`;
const instrumentId = 'jquants:72030';
const minute = 60_000;

async function fixture() {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {};',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	try {
		const { DB: db, HISTORY: bucket } = await runtime.getBindings<{
			DB: D1Database;
			HISTORY: R2Bucket;
		}>();
		for (const name of [
			'002_analysis_batch',
			'020_analysis_source',
			'021_analysis_scope',
			'027_private_watchlist_outcomes',
			'029_private_watchlist_alerts',
			'030_private_watchlist_mock_receipts'
		]) {
			const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
			await db.batch(
				sql
					.split(';')
					.filter((query) => query.trim())
					.map((query) => db.prepare(query))
			);
		}
		let clock = Date.parse(`${session}T10:55:00.000Z`);
		const now = () => clock;
		const store = new PrivateWatchlistAlerts(db, bucket, { now });
		const batch = new AnalysisBatchStore<Record<string, never>>(db, bucket, {
			source: 'private',
			scope: 'watchlist',
			now
		});
		async function publish(inputCutoffAt = asOf) {
			const run = await batch.enqueue({
				market: 'JP',
				sessionDate: session,
				inputCutoffAt,
				inputManifestHash: (inputCutoffAt === asOf ? 'a' : 'b').repeat(64),
				featureVersion: 'test',
				strategyVersion: 'test',
				eligibleInstrumentIds: [instrumentId]
			});
			const lease = await batch.claim(run.runKey);
			assert.ok(lease);
			assert.equal(
				(
					await batch.finish(run.runKey, lease.leaseToken, {
						completedInstrumentIds: [instrumentId],
						candidateCount: 1,
						result: {}
					})
				)?.status,
				'complete'
			);
			return run.runKey;
		}
		await store.setEnabled(true);
		clock = Date.parse(publishedAt);
		const runKey = await publish();
		async function seed(eventId: string, options: { expiredAttempt?: number } = {}) {
			const event: SignalEvent = {
				event_id: eventId,
				instrument_id: instrumentId,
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
			await db
				.prepare('INSERT INTO private_watchlist_signals VALUES (?, ?, ?, ?, ?, ?, ?)')
				.bind(
					eventId,
					instrumentId,
					runKey,
					publishedAt,
					JSON.stringify(event),
					'a'.repeat(64),
					session
				)
				.run();
			await db
				.prepare('INSERT INTO private_watchlist_run_signals VALUES (?, ?)')
				.bind(runKey, eventId)
				.run();
			const payload = {
				runKey,
				session,
				instrumentId,
				symbol: '72030',
				market: 'JP',
				strategyId: 'breakout_20',
				direction: 'bull',
				score: 91,
				rank: 1,
				grade: 'S',
				firstPublishedAt: publishedAt,
				asOf,
				coverage: { included: 1, requested: 1 },
				evidence: [{ group: 'trend', points: 25 }]
			};
			await db
				.prepare(
					`INSERT INTO private_watchlist_alerts (event_id,destination,first_run_key,first_published_at,
				instrument_id,strategy_id,direction,admission_day,admitted,cooldown_until_date,status,payload_json,created_at,
				available_at,attempts,lease_token,lease_expires_at)
				VALUES (?1,'discord_mock',?2,?3,?4,'breakout_20','bull',?5,1,'2026-08-31',?6,?7,?3,?3,?8,?9,?10)`
				)
				.bind(
					eventId,
					runKey,
					publishedAt,
					instrumentId,
					session,
					options.expiredAttempt ? 'leased' : 'pending',
					JSON.stringify(payload),
					options.expiredAttempt ?? 0,
					options.expiredAttempt ? 'lost-worker' : null,
					options.expiredAttempt ? publishedAt : null
				)
				.run();
		}
		return {
			runtime,
			db,
			bucket,
			now,
			store,
			seed,
			publish,
			setClock: (value: string | number) => {
				clock = typeof value === 'string' ? Date.parse(value) : value;
			}
		};
	} catch (cause) {
		await runtime.dispose();
		throw cause;
	}
}

test('mock delivery respects quiet hours, claims once, and atomically records a single grounded receipt', async () => {
	const f = await fixture();
	try {
		await f.seed('ordinary');
		let calls = 0;
		const delivery = new PrivateWatchlistAlerts(f.db, f.bucket, {
			now: f.now,
			sendMock: async (message) => {
				calls++;
				assert.match(message.embeds[0].title, /72030/);
				assert.equal(Object.hasOwn(message.embeds[0], 'url'), false);
				assert.deepEqual(message.allowed_mentions, { parse: [] });
			}
		});
		f.setClock(`${session}T13:00:00.000Z`);
		assert.equal(await delivery.advance(), false);
		assert.equal((await delivery.overview()).items[0].attempts, 0);
		f.setClock(`${session}T22:00:00.000Z`);
		await Promise.all([delivery.advance(), delivery.advance()]);
		assert.equal(calls, 1);
		assert.equal((await delivery.overview()).items[0].status, 'delivered');
		const receipt = await f.db
			.prepare('SELECT message_json FROM private_watchlist_mock_receipts')
			.first<string>('message_json');
		assert.match(receipt ?? '', /2026-08-24/);
		assert.equal(await delivery.advance(), false);
		assert.equal(
			await f.db
				.prepare('SELECT COUNT(*) AS n FROM private_watchlist_mock_receipts')
				.first<number>('n'),
			1
		);
		await assert.rejects(delivery.overview('bad cursor'), { code: 'alert_cursor' });
	} finally {
		await f.runtime.dispose();
	}
});

test('backs off temporary failures, recovers expired leases, and keeps a terminal failure history', async () => {
	const f = await fixture();
	try {
		await f.seed('retry');
		let calls = 0;
		const delivery = new PrivateWatchlistAlerts(f.db, f.bucket, {
			now: f.now,
			sendMock: async () => {
				if (++calls < 2) throw new MockAlertDeliveryFailure(true);
			}
		});
		assert.equal(await delivery.advance(), true);
		assert.equal((await delivery.overview()).items[0].reason, 'delivery_retry');
		assert.equal(await delivery.advance(), false);
		f.setClock(f.now() + minute);
		assert.equal(await delivery.advance(), true);
		assert.equal((await delivery.overview()).items[0].attempts, 2);
		assert.equal((await delivery.overview()).items[0].status, 'delivered');
		await f.seed('abandoned', { expiredAttempt: 3 });
		await f.seed('recover', { expiredAttempt: 1 });
		const reject = new PrivateWatchlistAlerts(f.db, f.bucket, {
			now: f.now,
			sendMock: async () => {
				throw new MockAlertDeliveryFailure(false);
			}
		});
		assert.equal(await reject.advance(), true);
		const items = (await reject.overview()).items;
		assert.equal(items.find((item) => item.eventId === 'abandoned')?.reason, 'lease_expired');
		assert.equal(items.find((item) => item.eventId === 'recover')?.reason, 'delivery_failed');
		assert.equal(items.find((item) => item.eventId === 'recover')?.attempts, 2);
		assert.equal(await reject.advance(), false);
	} finally {
		await f.runtime.dispose();
	}
});

test('a transient publication read failure leaves already admitted mock deliveries able to advance', async () => {
	const f = await fixture();
	try {
		await f.seed('already-admitted');
		await f.seed('pending-admission');
		await f.db
			.prepare("DELETE FROM private_watchlist_alerts WHERE event_id = 'pending-admission'")
			.run();
		const storage = new Proxy(f.bucket, {
			get(target, prop, receiver) {
				if (prop === 'get')
					return async () => {
						throw new Error('Synthetic publication read failure');
					};
				const value: unknown = Reflect.get(target, prop, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const delivery = new PrivateWatchlistAlerts(f.db, storage, { now: f.now });
		await assert.rejects(delivery.advance(), /Synthetic publication read failure/);
		assert.equal((await delivery.overview()).items[0].status, 'delivered');
	} finally {
		await f.runtime.dispose();
	}
});

test('does not confirm a mock delivery that crosses into quiet hours with its lease still active', async () => {
	const f = await fixture();
	try {
		await f.seed('quiet-boundary');
		f.setClock(`${session}T12:59:59.999Z`);
		const delivery = new PrivateWatchlistAlerts(f.db, f.bucket, {
			now: f.now,
			sendMock: async () => {
				f.setClock(`${session}T13:00:00.000Z`);
			}
		});
		assert.equal(await delivery.advance(), true);
		assert.equal(
			await f.db
				.prepare('SELECT COUNT(*) AS n FROM private_watchlist_mock_receipts')
				.first<number>('n'),
			0
		);
		assert.equal(await f.store.advance(), false);
		f.setClock(`${session}T22:00:00.000Z`);
		assert.equal(await f.store.advance(), true);
		assert.equal((await delivery.overview()).items[0].status, 'delivered');
	} finally {
		await f.runtime.dispose();
	}
});

test('opting out or publishing a newer ranking while a delivery is pending cannot produce a receipt', async () => {
	const f = await fixture();
	try {
		await f.seed('disabled-during-delivery');
		let started!: () => void;
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			started = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const delivery = new PrivateWatchlistAlerts(f.db, f.bucket, {
			now: f.now,
			sendMock: async () => {
				started();
				await hold;
			}
		});
		const running = delivery.advance();
		await ready;
		await delivery.setEnabled(false);
		release();
		await running;
		assert.equal((await delivery.overview()).items[0].reason, 'disabled');
		f.setClock(`${session}T10:56:00.000Z`);
		await f.store.setEnabled(true);
		f.setClock(Date.parse(publishedAt) + minute);
		await f.seed('superseded');
		await f.publish(`${session}T08:06:00.000Z`);
		assert.equal(await f.store.advance(), true);
		assert.equal((await f.store.overview()).items[0].reason, 'stale');
		assert.equal(
			await f.db
				.prepare('SELECT COUNT(*) AS n FROM private_watchlist_mock_receipts')
				.first<number>('n'),
			0
		);
	} finally {
		await f.runtime.dispose();
	}
});
