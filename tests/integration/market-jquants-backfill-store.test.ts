import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { exchangeSessions } from '@trendivis/providers';
import { ensureJpInsightsHistoryBootstrap } from '../../apps/web/src/lib/server/insights/jp-history-bootstrap.ts';
import { JQuantsBackfillStore } from '../../apps/web/src/lib/server/market-jquants-backfill-store.ts';

const runtime = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let now = Date.parse('2026-12-07T10:00:00Z');
let store: JQuantsBackfillStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of ['014_market_daily_scans.sql', '059_market_jquants_backfill.sql']) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	store = new JQuantsBackfillStore(db, { now: () => now, leaseMs: 100 });
});
after(() => runtime.dispose());

const input = { from: '2026-11-20', to: '2026-11-25', mode: 'fixture' } as const;

async function native(
	day: string,
	mode: 'fixture' | 'live',
	status: 'complete' | 'failed' | 'partial'
) {
	const id = crypto.randomUUID();
	await db
		.prepare(
			`INSERT INTO market_daily_scans (id,mode,provider,exchange,session_date,status,available_at)
		VALUES (?, ?, 'jquants', 'JP', ?, ?, ?)`
		)
		.bind(id, mode, day, status, now)
		.run();
	return id;
}

async function finishNative(jobId: string, status: 'complete' | 'partial' | 'failed') {
	await db
		.prepare('UPDATE market_daily_scans SET status = ?, lease_token = NULL WHERE id = ?')
		.bind(status, jobId)
		.run();
}

test('plans only covered historical sessions and fences the latest provider-ready session', async () => {
	await assert.rejects(store.preview({ ...input, to: '2026-12-07' }), { code: 'daily_boundary' });
	await assert.rejects(store.preview({ ...input, latestReadySession: '2026-11-25' }), {
		code: 'daily_boundary'
	});
	await assert.rejects(store.preview({ ...input, from: '2024-07-02' }), {
		code: 'calendar_coverage'
	});
	await assert.rejects(store.preview({ ...input, from: '2026-11-21', to: '2026-11-23' }), {
		code: 'no_sessions'
	});
	const original = await native('2026-11-20', 'fixture', 'complete');
	await native('2026-11-24', 'live', 'complete');
	const preview = await store.preview(input);
	assert.deepEqual(preview.sessionDates, ['2026-11-20', '2026-11-24', '2026-11-25']);
	assert.equal(preview.existingCompleteCount, 1);
	assert.equal(preview.existingScanCount, 1);
	assert.equal(await store.current(), null);
	assert.equal(
		await db.prepare('SELECT count(*) AS n FROM market_jquants_backfill_jobs').first('n'),
		0
	);
	assert.deepEqual(await store.getPreview(preview.previewId), preview);
	await assert.rejects(store.commit(preview.previewId, 'live'), { code: 'preview_mode' });

	const [run, retry] = await Promise.all([
		store.commit(preview.previewId, 'fixture'),
		store.commit(preview.previewId, 'fixture')
	]);
	assert.deepEqual(run, retry);
	assert.equal(run.status, 'paused');
	assert.equal(run.startedAt, null);
	assert.equal(await store.claim(run.runId), null);
	const dates = await store.listDates(run.runId);
	assert.equal(dates[0].scanId, original);
	assert.equal(dates[0].backfillOwned, false);
	assert.equal(dates[1].scanId, null);
	assert.equal(dates[1].status, 'pending');
	const different = await store.preview(input);
	await assert.rejects(store.commit(different.previewId), { code: 'backfill_open' });
	const livePreview = await store.preview({ from: '2026-11-24', to: '2026-11-24' });
	const live = await store.commit(livePreview.previewId);
	assert.equal(live.mode, 'live');
	await store.resume(live.runId);
	assert.equal(await store.claim(live.runId), null);
	assert.equal((await store.get(live.runId))?.status, 'complete');
	assert.equal((await store.current('fixture'))?.runId, run.runId);
});

test('keeps separate canonical dispatch ownership and does not let expired leases move a cursor', async () => {
	const existing = await store.current('fixture');
	assert.ok(existing);
	await store.resume(existing.runId);
	const claims = await Promise.all([store.claim(existing.runId), store.claim(existing.runId)]);
	assert.equal(claims.filter(Boolean).length, 1);
	const first = claims.find(Boolean);
	assert.ok(first);
	assert.equal(first.sessionDate, '2026-11-24');
	const deferredUntil = now + 2_000;
	const deferred = await store.settle(first, {
		availableAt: deferredUntil,
		reason: 'daily_priority'
	});
	assert.equal(deferred?.cursor, 1);
	assert.equal(deferred.waitReason, 'daily_priority');
	assert.equal(await store.claim(existing.runId), null);
	assert.equal((await store.listDates(existing.runId))[1].scanId, null);
	now = deferredUntil;
	const active = await store.claim(existing.runId);
	assert.ok(active);
	const [created, duplicate] = await Promise.all([
		store.ensureScan(active),
		store.ensureScan(active)
	]);
	assert.ok(created);
	assert.deepEqual(created, duplicate);
	assert.equal(created.backfillOwned, true);
	assert.equal(created.job.mode, 'fixture');
	const steps = await db
		.prepare('SELECT symbol FROM market_daily_scan_symbols WHERE job_id = ? ORDER BY symbol')
		.bind(created.job.id)
		.all();
	assert.deepEqual(steps.results, [{ symbol: '@master' }, { symbol: '@prices' }]);
	await store.pause(existing.runId);
	assert.equal(await store.ensureScan(active), null);
	assert.equal(await store.settle(active), null);
	await store.resume(existing.runId);
	const recovered = await store.claim(existing.runId);
	assert.ok(recovered);
	assert.equal(recovered.scanId, created.job.id);
	assert.equal((await store.ensureScan(recovered))?.job.id, created.job.id);
	const availableAt = now + 5_000;
	await store.settle(recovered, { availableAt, reason: 'budget' });
	assert.equal((await store.get(existing.runId))?.waitReason, 'budget');
	assert.equal(await store.claim(existing.runId), null);
	now = availableAt;
	const leased = await store.claim(existing.runId);
	assert.ok(leased);
	now += 100;
	assert.equal(await store.settle(leased), null);
	const newLease = await store.claim(existing.runId);
	assert.ok(newLease);
	assert.notEqual(newLease.leaseToken, leased.leaseToken);
	await finishNative(created.job.id, 'partial');
	assert.equal((await store.settle(newLease))?.cursor, 2);
	const final = await store.claim(existing.runId);
	assert.ok(final);
	const finalJob = await store.ensureScan(final);
	assert.ok(finalJob);
	await finishNative(finalJob.job.id, 'failed');
	const settled = await store.settle(final);
	assert.equal(settled?.status, 'partial');
	assert.equal(settled.completedCount, 1);
	assert.equal(settled.partialCount, 1);
	assert.equal(settled.failedCount, 1);
	assert.equal(await store.resume(existing.runId), null);
});

test('rejects duplicate resumes and prevents a paused worker from stopping newer leases', async () => {
	const preview = await store.preview({ ...input, from: '2026-11-26', to: '2026-11-26' });
	const run = await store.commit(preview.previewId);
	await store.resume(run.runId, { started: false });
	const first = await store.claim(run.runId);
	assert.ok(first);
	assert.equal(await store.resume(run.runId, { started: false }), null);
	assert.equal(await store.isLeaseActive(first), true);
	assert.equal(await store.isLeaseActive({ ...first, ordinal: first.ordinal + 1 }), false);
	assert.equal((await store.get(run.runId))?.leaseExpiresAt, first.leaseExpiresAt);
	assert.equal((await store.pause(run.runId, { leaseToken: first.leaseToken }))?.status, 'paused');
	assert.equal(await store.pause(run.runId), null);
	assert.equal(await store.isLeaseActive(first), false);
	assert.equal(await store.resume(run.runId, { started: false }), null);
	assert.equal((await store.resume(run.runId, { started: true }))?.status, 'running');
	const second = await store.claim(run.runId);
	assert.ok(second);
	assert.equal(await store.pause(run.runId, { leaseToken: first.leaseToken }), null);
	assert.equal(await store.isLeaseActive(first), false);
	assert.equal(await store.isLeaseActive(second), true);
	now = second.leaseExpiresAt;
	assert.equal(await store.isLeaseActive(second), false);
	assert.equal(await store.pause(run.runId, { leaseToken: second.leaseToken }), null);
	const latest = await store.claim(run.runId);
	assert.ok(latest);
	assert.equal((await store.pause(run.runId))?.status, 'paused');
	assert.equal(await store.isLeaseActive(latest), false);
});

test('keeps the completed first year when the daily target advances past that year', async () => {
	const from = '2025-01-06';
	const to = '2026-01-06';
	const dates = exchangeSessions('JP', from, to)!.map(({ date }) => date);
	await db
		.prepare(
			`INSERT INTO market_daily_scans (id, mode, provider, exchange, session_date, status, available_at)
			SELECT 'initial-' || value, 'live', 'jquants', 'JP', value, 'complete', ?
			FROM json_each(?)`
		)
		.bind(now, JSON.stringify(dates))
		.run();
	const preview = await store.preview({ from, to, mode: 'live', latestReadySession: '2026-01-07' });
	const initial = await store.commit(preview.previewId);
	await store.resume(initial.runId);
	assert.equal(await store.claim(initial.runId), null);
	assert.equal((await store.get(initial.runId))?.status, 'complete');
	assert.deepEqual(await ensureJpInsightsHistoryBootstrap(db, Date.parse('2027-12-10T10:00:00Z')), {
		status: 'already_complete',
		runId: initial.runId
	});
});

test('materializes a five-year verified calendar in a bounded D1 batch and rejects expired previews', async () => {
	const from = '2021-11-30';
	const to = '2026-11-30';
	const sessions: { date: string; closesAt: string }[] = [];
	for (
		const day = new Date(from);
		day.toISOString().slice(0, 10) <= to;
		day.setUTCDate(day.getUTCDate() + 1)
	) {
		if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
		const date = day.toISOString().slice(0, 10);
		sessions.push({ date, closesAt: `${date}T06:30:00.000Z` });
	}
	const wide = new JQuantsBackfillStore(db, {
		now: () => now,
		calendar: () => ({ source: 'synthetic_calendar', coverage: { from, to }, sessions })
	});
	const old = await wide.preview({ from, to });
	now = old.expiresAt;
	await assert.rejects(wide.commit(old.previewId), { code: 'preview_expired' });
	const plan = await wide.preview({ from, to });
	assert.ok(plan.sessionCount > 1_250);
	const run = await wide.commit(plan.previewId);
	assert.equal(
		await db
			.prepare('SELECT count(*) AS n FROM market_jquants_backfill_dates WHERE run_id = ?')
			.bind(run.runId)
			.first('n'),
		plan.sessionCount
	);
	assert.equal(
		(await wide.listDates(run.runId, { offset: plan.sessionCount - 1, limit: 1 }))[0].sessionDate,
		to
	);
});
