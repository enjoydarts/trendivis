import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { MarketTopixBackfillStore } from '../../apps/web/src/lib/server/market-topix-backfill-store.ts';

const runtime = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: MarketTopixBackfillStore;
let now = Date.parse('2026-12-07T10:00:00Z');
const anchor = '2026-11-30';
const sessionDates: string[] = [];
for (
	const day = new Date(anchor);
	sessionDates.length < 301;
	day.setUTCDate(day.getUTCDate() - 1)
) {
	if (day.getUTCDay() > 0 && day.getUTCDay() < 6)
		sessionDates.unshift(day.toISOString().slice(0, 10));
}
const required = sessionDates.slice(-3);
const window = { from: required[0], to: required[2], sessionDates: required };
const base = {
	mode: 'fixture',
	kind: 'bootstrap',
	anchor,
	sessionDates,
	calendarHash: 'a'.repeat(64),
	windows: [window]
} as const;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const file of ['010_market_import.sql', '060_market_topix_backfill.sql']) {
		const migration = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
		await db.batch(
			migration
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	store = new MarketTopixBackfillStore(db, { now: () => now, leaseMs: 100, maxAttempts: 2 });
});
after(() => runtime.dispose());

test('freezes 301 sessions and bounded disjoint windows with replay-safe confirmation', async () => {
	await assert.rejects(store.preview({ ...base, sessionDates: sessionDates.slice(1) }), {
		code: 'invalid_plan'
	});
	await assert.rejects(store.preview({ ...base, windows: [window, window] }), {
		code: 'invalid_windows'
	});
	await assert.rejects(store.preview({ ...base, windows: [{ ...window, from: '2026-10-31' }] }), {
		code: 'invalid_windows'
	});
	const preview = await store.preview(base);
	assert.deepEqual(await store.getPreview(preview.previewId), preview);
	assert.equal(preview.knownSessionCount, 298);
	assert.equal(await store.current(), null);
	await assert.rejects(store.commit(preview.previewId, { mode: 'live' }), { code: 'preview_mode' });
	const [run, duplicate] = await Promise.all([
		store.commit(preview.previewId),
		store.commit(preview.previewId)
	]);
	assert.deepEqual(run, duplicate);
	assert.equal(run.status, 'paused');
	assert.equal(run.verifiedCount, 298);
	assert.equal(await store.claim(run.runId), null);
	const rejected = await store.preview(base);
	await assert.rejects(store.commit(rejected.previewId), { code: 'backfill_open' });
	assert.deepEqual((await store.listWindows(run.runId))[0].sessionDates, required);
});

test('resumes synthetic archive verification without creating native imports or repeating the import phase', async () => {
	const run = await store.current('fixture');
	assert.ok(run);
	await store.resume(run.runId, { started: false });
	const claims = await Promise.all([store.claim(run.runId), store.claim(run.runId)]);
	assert.equal(claims.filter(Boolean).length, 1);
	const lease = claims.find(Boolean);
	assert.ok(lease);
	assert.equal(lease.phase, 'import');
	assert.match(lease.importId, /^topix-v1-[a-f0-9-]+-0$/);
	const first = await store.markImported(lease, { fixtureDates: required.slice(0, 2) });
	assert.equal(first?.cursor, 0);
	assert.equal(await store.isLeaseActive(lease), false);
	const verify = await store.claim(run.runId);
	assert.ok(verify);
	assert.equal(verify.phase, 'verify');
	assert.equal(verify.importId, lease.importId);
	assert.deepEqual(verify.receivedDates, required.slice(0, 2));
	assert.equal(await store.markImported(verify, { fixtureDates: required }), null);
	await store.fail(verify, {
		reason: 'verification_failed',
		retryable: true,
		availableAt: now + 500
	});
	assert.equal(await store.claim(run.runId), null);
	now += 500;
	const recover = await store.claim(run.runId);
	assert.ok(recover);
	assert.equal(recover.phase, 'verify');
	assert.equal(recover.attempts, 1);
	assert.equal(recover.importId, verify.importId);
	const done = await store.completeWindow(recover, { verifiedDates: required.slice(0, 2) });
	assert.equal(done?.status, 'partial');
	assert.equal(done.verifiedCount, 300);
	assert.equal(done.missingCount, 1);
	assert.equal((await store.listWindows(run.runId))[0].reason, 'missing_sessions');
	assert.equal(await db.prepare('SELECT count(*) AS n FROM market_import_jobs').first('n'), 0);
});

test('verifies stored-only windows and fences stale paused workers', async () => {
	const plan = await store.preview({
		...base,
		kind: 'repair',
		windows: [{ ...window, verifyOnly: true }]
	});
	const run = await store.commit(plan.previewId, { start: true });
	const old = await store.claim(run.runId);
	assert.ok(old);
	assert.equal(old.phase, 'verify');
	assert.equal(old.verifyOnly, true);
	assert.equal(await store.resume(run.runId), null);
	const paused = await store.pause(run.runId, {
		leaseToken: old.leaseToken,
		reason: 'provider_denied'
	});
	assert.equal(paused?.waitReason, 'provider_denied');
	assert.equal(await store.resume(run.runId, { started: false }), null);
	await store.resume(run.runId, { started: true });
	const renewed = await store.claim(run.runId);
	assert.ok(renewed);
	assert.equal(await store.pause(run.runId, { leaseToken: old.leaseToken }), null);
	assert.equal(await store.completeWindow(old, { verifiedDates: required }), null);
	const done = await store.completeWindow(renewed, { verifiedDates: required });
	assert.equal(done?.status, 'complete');
	assert.equal(done.verifiedCount, 301);
	assert.equal(await db.prepare('SELECT count(*) AS n FROM market_import_jobs').first('n'), 0);
});

test('live import stage requires a bound canonical receipt and retains its stage through verification failure', async () => {
	const expired = await store.preview({ ...base, mode: 'live' });
	now = expired.expiresAt;
	await assert.rejects(store.commit(expired.previewId), { code: 'preview_expired' });
	const plan = await store.preview({ ...base, mode: 'live' });
	const run = await store.commit(plan.previewId, { start: true });
	const lease = await store.claim(run.runId);
	assert.ok(lease);
	assert.equal(await store.markImported(lease), null);
	await db.batch([
		db.prepare(
			`INSERT INTO market_instruments VALUES ('jquants:TOPIX','jquants','JP','TOPIX','{}','2026-12-07T00:00:00.000Z')`
		),
		db
			.prepare(
				`INSERT INTO market_import_jobs (id,instrument_id,instrument_json,from_session,to_session,request_count,observed_at,received)
			VALUES (?, 'jquants:TOPIX', '{}', ?, ?, 1, '2026-12-07T00:00:00.000Z', 0)`
			)
			.bind(lease.importId, lease.from, lease.to)
	]);
	now = lease.leaseExpiresAt;
	assert.equal(await store.markImported(lease), null);
	const recovered = await store.claim(run.runId);
	assert.ok(recovered);
	assert.equal(recovered.importId, lease.importId);
	assert.ok(await store.markImported(recovered));
	const verify = await store.claim(run.runId);
	assert.ok(verify);
	assert.deepEqual(verify.receivedDates, []);
	assert.equal((await store.completeWindow(verify, { verifiedDates: [] }))?.status, 'partial');
	assert.equal((await store.listWindows(run.runId))[0].reason, 'no_rows');
});

test('an already verified roll-forward closes with no import or verification windows', async () => {
	const preview = await store.preview({ ...base, kind: 'roll_forward', windows: [] });
	const run = await store.commit(preview.previewId, { start: true });
	assert.equal(run.status, 'complete');
	assert.equal(run.verifiedCount, 301);
	assert.equal(run.missingCount, 0);
	assert.equal(run.windowCount, 0);
	assert.equal(run.finishedAt, now);
	assert.deepEqual(await store.listWindows(run.runId), []);
	assert.equal(await store.claim(run.runId), null);
});
