import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import type { Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import {
	MarketImportStore,
	MarketTopixImportLeaseError,
	type MarketImport,
	type MarketTopixImportLease
} from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketTopixBackfillStore } from '../../apps/web/src/lib/server/market-topix-backfill-store.ts';

const topix: Instrument = {
	id: 'jquants:TOPIX',
	provider: 'jquants',
	market: 'JP',
	symbol: 'TOPIX',
	name: 'TOPIX',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'index'
};
const from = '2026-11-24';
const to = '2026-11-27';

function input(revision: string, observedAt = new Date().toISOString()): MarketImport {
	return {
		instrument: topix,
		from,
		to,
		requests: 1,
		observedAt,
		bars: [
			{
				session: to,
				open: 101,
				high: 103,
				low: 100,
				close: 102,
				basis: 'raw',
				adjustedClose: null,
				volume: null,
				availableAt: observedAt,
				revision
			}
		]
	};
}

test('expired and revoked native TOPIX leases cannot leave any price writes, and exact replay is idempotent', async (context) => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	context.after(() => runtime.dispose());
	const db = await runtime.getD1Database('DB');
	const bucket = await runtime.getR2Bucket('HISTORY');
	for (const file of ['010_market_import.sql', '060_market_topix_backfill.sql']) {
		const migration = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			migration
				.split(';')
				.filter((line) => line.trim())
				.map((sql) => db.prepare(sql))
		);
	}
	const store = new MarketImportStore(db, bucket);
	const plans = new MarketTopixBackfillStore(db, {
		now: () => Math.max(Date.now(), Date.parse('2026-12-07T00:00:00Z'))
	});
	const calendar = exchangeSessions('JP', '2025-01-01', to);
	assert.ok(calendar);
	const sessionDates = calendar.slice(-301).map(({ date }) => date);
	const preview = await plans.preview({
		mode: 'live',
		kind: 'bootstrap',
		anchor: to,
		calendarHash: 'a'.repeat(64),
		sessionDates,
		windows: [{ from, to, sessionDates: sessionDates.filter((date) => date >= from) }]
	});
	const run = await plans.commit(preview.previewId, { start: true });
	const lease = await plans.claim(run.runId);
	assert.ok(lease);
	const { runId, importId: id } = lease;
	const topixLease: MarketTopixImportLease = {
		runId,
		ordinal: lease.ordinal,
		leaseToken: lease.leaseToken
	};
	await db
		.prepare('UPDATE market_topix_backfill_runs SET lease_expires_at=? WHERE run_id=?')
		.bind(Date.now() - 1000, runId)
		.run();

	const options = { id, topixLease };
	const counts = async () =>
		db
			.prepare(
				`SELECT
		(SELECT count(*) FROM market_instruments) AS instruments,
		(SELECT count(*) FROM market_import_jobs) AS jobs,
		(SELECT count(*) FROM market_bar_revisions) AS revisions,
		(SELECT count(*) FROM market_bar_observations) AS observations`
			)
			.first();
	await assert.rejects(store.save(input('expired'), options), MarketTopixImportLeaseError);
	assert.deepEqual(await counts(), { instruments: 0, jobs: 0, revisions: 0, observations: 0 });

	await db
		.prepare('UPDATE market_topix_backfill_runs SET lease_expires_at=? WHERE run_id=?')
		.bind(Date.now() + 5 * 60_000, runId)
		.run();
	await assert.rejects(
		store.save(input('invalid'), {
			id,
			topixLease: { ...topixLease, leaseToken: 'revoked' }
		}),
		MarketTopixImportLeaseError
	);
	await assert.rejects(
		store.save({ ...input('invalid-range'), from: '2026-11-25' }, options),
		MarketTopixImportLeaseError
	);
	assert.deepEqual(await counts(), { instruments: 0, jobs: 0, revisions: 0, observations: 0 });

	let entered!: () => void;
	const staging = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const resume = new Promise<void>((resolve) => {
		release = resolve;
	});
	const delayed = new MarketImportStore(db, {
		get: bucket.get.bind(bucket),
		async put(...args) {
			const artifact = await bucket.put(...args);
			entered();
			await resume;
			return artifact;
		}
	});
	const staleWriter = delayed.save(input('stale-after-staging'), options);
	const newToken = crypto.randomUUID();
	const replacement = { id, topixLease: { ...topixLease, leaseToken: newToken } };
	let winner;
	try {
		await Promise.race([
			staging,
			staleWriter.then(() => assert.fail('Expected a staged write before commit'))
		]);
		await db
			.prepare('UPDATE market_topix_backfill_runs SET lease_token = ? WHERE run_id = ?')
			.bind(newToken, runId)
			.run();
		winner = await store.save(input('winner'), replacement);
		assert.equal(winner.id, id);
		assert.equal(winner.received, 1);
	} finally {
		release();
	}
	assert.deepEqual(await staleWriter, winner);
	assert.deepEqual(await counts(), { instruments: 1, jobs: 1, revisions: 1, observations: 1 });

	await db
		.prepare('UPDATE market_topix_backfill_runs SET lease_expires_at=? WHERE run_id=?')
		.bind(Date.now() - 1000, runId)
		.run();
	assert.deepEqual(await store.save(input('replayed-with-different-bytes'), options), winner);
	assert.deepEqual(await counts(), { instruments: 1, jobs: 1, revisions: 1, observations: 1 });
	assert.equal(
		await db.prepare('SELECT revision FROM market_bar_observations').first('revision'),
		'winner'
	);
});
