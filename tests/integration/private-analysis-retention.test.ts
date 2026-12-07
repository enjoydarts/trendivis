import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { sha256 } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import {
	PrivateAnalysisRetention,
	type PrivateRetentionTarget
} from '../../apps/web/src/lib/server/v03/private-retention.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let bucket: Awaited<ReturnType<typeof runtime.getR2Bucket>>;
let retention: PrivateAnalysisRetention;
let index = 0;
const encode = new TextEncoder();
const instrumentId = 'jquants:72030';
const now = Date.now();
const session = { tokenHash: 'test-owner', issuedAt: now };
const stale = { tokenHash: 'stale-owner', issuedAt: now };

before(async () => {
	db = await runtime.getD1Database('DB');
	bucket = await runtime.getR2Bucket('HISTORY');
	const root = new URL('../../migrations/', import.meta.url);
	for (const file of (await readdir(root)).filter((name) => /^\d{3}_.+\.sql$/.test(name)).sort()) {
		const sql = await readFile(new URL(file, root), 'utf8');
		// Preserve trigger bodies when compiling each migration as one transactional batch.
		const statements = sql
			.replace(
				/\bCREATE TRIGGER\b[\s\S]*?\bEND;/g,
				(trigger) => trigger.slice(0, -1).replaceAll(';', '\u001f') + ';'
			)
			.split(';')
			.map((statement) => statement.trim().replaceAll('\u001f', ';'))
			.filter(Boolean);
		await db.batch(statements.map((statement) => db.prepare(statement)));
	}
	await db.batch([
		db.prepare("INSERT INTO passkey_owner VALUES (1, 'synthetic-handle')"),
		db.prepare(`INSERT INTO passkey_credentials
			(id,label,public_key,sign_count,transports,created_at)
			VALUES ('synthetic','test',x'00',0,'[]',0)`),
		db
			.prepare("INSERT INTO passkey_sessions VALUES (?1,'synthetic',?2,?3)")
			.bind(session.tokenHash, now, now + 60 * 60 * 1000),
		db
			.prepare("INSERT INTO passkey_sessions VALUES (?1,'synthetic',?2,?3)")
			.bind(stale.tokenHash, now - 6 * 60 * 1000, now + 60 * 60 * 1000)
	]);
	retention = new PrivateAnalysisRetention(db, bucket);
});

after(() => runtime.dispose());

async function run({
	scope = 'watchlist',
	market = 'JP',
	status = 'partial',
	source = 'private'
}: {
	scope?: 'default' | 'watchlist';
	market?: 'JP' | 'US';
	status?: string;
	source?: string;
} = {}) {
	const runKey = await sha256(encode.encode(`synthetic-retention-${index++}`));
	const id = market === 'JP' ? instrumentId : 'eodhd:US:AAA';
	await db
		.prepare(
			`INSERT INTO analysis_runs
		(run_key,market,session_date,input_manifest_hash,input_cutoff_at,feature_version,
		 strategy_version,eligible_ids_json,eligible_count,status,created_at,source,scope,
		 attempts,finished_at,completed_count,published_at,retry_after_at)
		VALUES (?1,?2,'2026-11-30',?1,'2026-11-30T09:00:00.000Z','f1','s1',
		 ?3,1,?4,'2026-11-30T09:00:00.000Z',?5,?6,1,'2026-11-30T09:00:00.000Z',
		 CASE WHEN ?4='complete' THEN 1 ELSE 0 END,
		 CASE WHEN ?4='complete' THEN '2026-11-30T09:00:00.000Z' END,
		 '2026-11-30T09:05:00.000Z')`
		)
		.bind(runKey, market, JSON.stringify([id]), status, source, scope)
		.run();
	return {
		runKey,
		scope,
		...(scope === 'default' ? { instrumentId: id } : {})
	} satisfies PrivateRetentionTarget;
}

async function confirmation(target: PrivateRetentionTarget) {
	const plan = await retention.preview(target);
	assert.ok(plan?.canPurge && plan.previewHash);
	return { confirmation: plan.confirmation, previewHash: plan.previewHash };
}

function key(target: PrivateRetentionTarget, part: number) {
	return `analysis-v03/private/watchlist/features/${target.runKey}/${part}/${'f'.repeat(64)}.json.gz`;
}

async function intent(target: PrivateRetentionTarget, artifact: string, settled: boolean) {
	await db
		.prepare(
			`INSERT INTO private_analysis_artifact_intents
		(run_key,artifact_key,write_id,issued_at,settled_at)
		VALUES (?1,?2,'synthetic-writer','2026-11-30T09:00:00.000Z',?3)`
		)
		.bind(target.runKey, artifact, settled ? '2026-11-30T09:00:00.000Z' : null)
		.run();
}

test('a stale passkey and an outdated preview cannot detach private analysis', async () => {
	const target = await run();
	const confirm = await confirmation(target);
	await assert.rejects(retention.begin(target, confirm, stale), { code: 'fresh_passkey_required' });
	await assert.rejects(retention.begin(target, { ...confirm, confirmation: 'bad' }, session), {
		code: 'private_retention_confirmation'
	});
	await db
		.prepare('UPDATE analysis_runs SET attempts = attempts + 1 WHERE run_key = ?')
		.bind(target.runKey)
		.run();
	await assert.rejects(retention.begin(target, confirm, session), {
		code: 'private_retention_changed'
	});
	assert.equal((await retention.preview(target))?.attempts, 2);
	assert.equal(
		(await retention.preview({ ...target, scope: 'default', instrumentId })) ?? null,
		null
	);
});

test('detaches a covered run once and removes or fences exact keys without changing shared data', async () => {
	const target = await run();
	const removable = key(target, 1);
	const uncertain = key(target, 2);
	const unrelated = `analysis-v03/private/watchlist/normalized/JP/2026/11/${'f'.repeat(64)}.parquet`;
	await intent(target, removable, true);
	await intent(target, uncertain, false);
	await bucket.put(removable, 'old private bytes');
	await bucket.put(unrelated, 'shared market partition');
	const confirm = await confirmation(target);
	const [first, replay] = await Promise.all([
		retention.begin(target, confirm, session),
		retention.begin(target, confirm, session)
	]);
	assert.equal(first.state, 'pending');
	assert.equal(first.requestedAt, replay.requestedAt);

	// Once the deletion began, changing the intent acknowledgment must not change its disposition.
	await db
		.prepare(
			`UPDATE private_analysis_artifact_intents SET settled_at = issued_at
		WHERE run_key = ? AND artifact_key = ?`
		)
		.bind(target.runKey, uncertain)
		.run();
	const done = await retention.advance(target, session);
	assert.equal(done.state, 'complete');
	assert.equal(done.cleanedKeys, 2);
	assert.equal(done.guardedKeys, 1);
	assert.equal(await bucket.get(removable), null);
	assert.equal(await bucket.put(uncertain, 'delayed', { onlyIf: { etagDoesNotMatch: '*' } }), null);
	assert.equal((await bucket.head(uncertain))?.size, 0);
	assert.equal(await (await bucket.get(unrelated))?.text(), 'shared market partition');
	assert.deepEqual(await retention.advance(target, session), done);
});

test('legacy singleton metadata removal retains R2 and is isolated by instrument and publication protection', async () => {
	const target = await run({ scope: 'default', market: 'US', status: 'failed' });
	const legacy = `analysis-v03/private/features/${target.runKey}/${'f'.repeat(64)}.json.gz`;
	await db
		.prepare('DELETE FROM private_analysis_artifact_coverage WHERE run_key = ?')
		.bind(target.runKey)
		.run();
	await bucket.put(legacy, 'older bytes');
	assert.equal(await retention.preview({ ...target, instrumentId: instrumentId }), null);
	const status = await retention.begin(target, await confirmation(target), session);
	assert.equal(status.state, 'metadata_only');
	assert.equal(await (await bucket.get(legacy))?.text(), 'older bytes');
	assert.equal(await retention.preview({ ...target, instrumentId: instrumentId }), null);
	assert.equal((await retention.preview(target))?.retention?.state, 'metadata_only');

	const complete = await run({ status: 'complete' });
	assert.equal((await retention.preview(complete))?.reason, 'published');
	const fixture = await run({ source: 'fixture', scope: 'default' });
	assert.equal(await retention.preview(fixture), null);
});

test('resumes the same bounded page after an R2 failure and accounts for each key once', async () => {
	const target = await run();
	const keys = Array.from({ length: 10 }, (_, index) => key(target, index));
	for (const artifact of keys) {
		await intent(target, artifact, true);
		await bucket.put(artifact, 'artifact');
	}
	const pages: string[][] = [];
	const service = new PrivateAnalysisRetention(db, {
		put: bucket.put.bind(bucket),
		async delete(keys) {
			assert.ok(Array.isArray(keys));
			pages.push(keys);
			await bucket.delete(keys);
			if (pages.length === 1) throw new Error('Acknowledgment lost after applied R2 deletion');
		}
	});
	await service.begin(target, await confirmation(target), session);
	const failed = await service.advance(target, session);
	assert.equal(failed.state, 'pending');
	assert.equal(failed.lastError, true);
	assert.equal(failed.cleanedKeys, 0);
	const resumed = await service.advance(target, session);
	assert.equal(resumed.state, 'pending');
	assert.equal(resumed.lastError, false);
	assert.equal(resumed.cleanedKeys, 8);
	assert.deepEqual(pages[0], pages[1]);
	const done = await service.advance(target, session);
	assert.equal(done.state, 'complete');
	assert.equal(done.cleanedKeys, 10);
	assert.deepEqual(pages[2], keys.slice(8));
});

test('an expired cleanup lease cannot checkpoint after the next owner advance', async () => {
	const target = await run();
	const uncertain = key(target, 1);
	await intent(target, uncertain, false);
	let entered!: () => void;
	const waitForGuard = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let resume!: () => void;
	const resumeGuard = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let clock = Date.now();
	let writes = 0;
	const service = new PrivateAnalysisRetention(
		db,
		{
			delete: bucket.delete.bind(bucket),
			async put(...args) {
				if (++writes === 1) {
					entered();
					await resumeGuard;
				}
				return bucket.put(...args);
			}
		},
		() => clock
	);
	await service.begin(target, await confirmation(target), session);
	const stalled = service.advance(target, session);
	try {
		await waitForGuard;
		assert.equal((await service.advance(target, session)).cleanedKeys, 0);
		clock += 60_001;
		const takeover = await service.advance(target, session);
		assert.equal(takeover.state, 'complete');
		assert.equal(takeover.cleanedKeys, 1);
		assert.equal(takeover.guardedKeys, 1);
		resume();
		assert.deepEqual(await stalled, takeover);
		assert.equal(
			await bucket.put(uncertain, 'delayed', { onlyIf: { etagDoesNotMatch: '*' } }),
			null
		);
	} finally {
		resume();
		await stalled;
	}
});

test('rechecks proof references, revoked sessions and retry transitions after the dry-run', async () => {
	const protectedTarget = await run();
	const preview = await confirmation(protectedTarget);
	await db
		.prepare(
			`INSERT INTO private_watchlist_signals
		(event_id,instrument_id,first_run_key,first_published_at,event_json,first_input_manifest_hash,first_session_date)
		VALUES ('synthetic-protected',?1,?2,'2026-11-30T09:00:00.000Z','{}',?2,'2026-11-30')`
		)
		.bind(instrumentId, protectedTarget.runKey)
		.run();
	await assert.rejects(retention.begin(protectedTarget, preview, session), {
		code: 'private_retention_changed'
	});
	assert.equal((await retention.preview(protectedTarget))?.reason, 'protected');

	const retried = await run();
	const outdated = await confirmation(retried);
	await db
		.prepare("UPDATE analysis_runs SET status = 'queued' WHERE run_key = ?")
		.bind(retried.runKey)
		.run();
	await assert.rejects(retention.begin(retried, outdated, session), {
		code: 'private_retention_changed'
	});
	assert.equal((await retention.preview(retried))?.reason, 'not_terminal');

	const revoked = { tokenHash: 'revoked-owner', issuedAt: now };
	await db
		.prepare("INSERT INTO passkey_sessions VALUES (?1,'synthetic',?2,?3)")
		.bind(revoked.tokenHash, now, now + 60 * 60 * 1000)
		.run();
	const target = await run();
	await retention.begin(target, await confirmation(target), revoked);
	await db
		.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?')
		.bind(revoked.tokenHash)
		.run();
	await assert.rejects(retention.advance(target, revoked), { code: 'fresh_passkey_required' });
	assert.equal((await retention.preview(target))?.retention?.state, 'pending');
	assert.equal((await retention.advance(target, session)).state, 'complete');
});
