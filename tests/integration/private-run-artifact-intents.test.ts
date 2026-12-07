import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { AnalysisSnapshotBucket } from '../../apps/web/src/lib/server/v03/batch.ts';
import {
	PrivateRunArtifactLeaseError,
	privateRunArtifactBucket,
	privateRunOwnsArtifact
} from '../../apps/web/src/lib/server/v03/private-run-artifacts.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const beforeExpiry = () => Date.parse('2026-08-21T02:00:00Z');
const end = '2026-08-21T02:01:00.000Z';
const lease = 'synthetic-lease';
const legacy = 'a'.repeat(64);
const current = 'b'.repeat(64);
const runDate = '2026-08-20';
const hash = 'f'.repeat(64);
const condition = { onlyIf: { etagDoesNotMatch: '*' } } as const;
let db: D1Database;
let bucket: R2Bucket;

async function migrate(name: string) {
	const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
	const statements = name.startsWith('056') ? sql.trim().split(/\n\s*\n/) : sql.split(';');
	await db.batch(statements.filter((part) => part.trim()).map((part) => db.prepare(part)));
}

async function activeRun(runKey: string) {
	await db
		.prepare(
			`INSERT INTO analysis_runs
				(run_key,market,session_date,input_manifest_hash,input_cutoff_at,feature_version,
				 strategy_version,eligible_ids_json,eligible_count,status,lease_token,lease_expires_at,
				 created_at,source,scope)
			VALUES (?1,'JP',?2,'synthetic-manifest',?3,'1','1','[]',0,'active',?4,?5,?3,'private','watchlist')`
		)
		.bind(runKey, runDate, new Date(beforeExpiry()).toISOString(), lease, end)
		.run();
}

function receipt(runKey: string, part: number) {
	return `analysis-v03/private/watchlist/chunks/${runKey}/${part}/${hash}.json.gz`;
}

function writes(key: string) {
	return db
		.prepare('SELECT settled_at FROM private_analysis_artifact_intents WHERE artifact_key = ?')
		.bind(key)
		.all<{ settled_at: string | null }>();
}

before(async () => {
	db = await runtime.getD1Database('DB');
	({ HISTORY: bucket } = await runtime.getBindings<{ HISTORY: R2Bucket }>());
	for (const migration of ['002_analysis_batch', '020_analysis_source', '021_analysis_scope'])
		await migrate(migration);
	await activeRun(legacy);
	await migrate('056_private_analysis_artifact_intents');
	await activeRun(current);
});
after(async () => runtime.dispose());

test('recognizes only the canonical exclusive run-owned namespaces', () => {
	const identity = {
		runKey: current,
		market: 'JP',
		scope: 'watchlist',
		sessionDate: runDate
	} as const;
	for (const key of [
		`analysis/v1/private/watchlist/staged/JP/${runDate}/${current}/${hash}.json`,
		`analysis-v03/private/watchlist/features/${current}/${hash}.json.gz`,
		`analysis-v03/private/watchlist/features/${current}/799/${hash}.json.gz`,
		`analysis-v03/private/watchlist/ranked-parts/${current}/3/${hash}.json.gz`,
		receipt(current, 0)
	])
		assert.ok(privateRunOwnsArtifact(key, identity), key);
	for (const key of [
		receipt(legacy, 0),
		receipt(current, 800),
		receipt(current, 0).replace('/0/', '/00/'),
		receipt(current, 0) + '\n',
		`analysis-v03/private/watchlist/normalized/JP/2026/08/${hash}.parquet`,
		`analysis-v03/private/watchlist/raw/${current}/${hash}.json.gz`,
		`analysis/v1/private/staged/JP/${runDate}/${current}/${hash}.json`
	])
		assert.equal(privateRunOwnsArtifact(key, identity), false, key);
});

test('records only covered, accepted writes and settles a conditional no-op', async () => {
	const payload = new TextEncoder().encode('synthetic artifact');
	const oldKey = receipt(legacy, 0);
	const key = receipt(current, 0);
	await privateRunArtifactBucket(db, bucket, legacy, lease, beforeExpiry).put(
		oldKey,
		payload,
		condition
	);
	assert.equal((await writes(oldKey)).results.length, 0);
	assert.equal(await (await bucket.get(oldKey))?.text(), 'synthetic artifact');
	const scoped = privateRunArtifactBucket(db, bucket, current, lease, beforeExpiry);
	assert.ok(await scoped.put(key, payload, condition));
	assert.equal(await scoped.put(key, payload, condition), null);
	const recorded = (await writes(key)).results;
	assert.equal(recorded.length, 2);
	assert.ok(recorded.every(({ settled_at }) => settled_at !== null));
	await assert.rejects(scoped.put(receipt(legacy, 1), payload, condition), /artifact key/);
	await assert.rejects(scoped.put(receipt(current, 5), payload), /create-only/);
	for (const [token, time] of [
		['stale-token', beforeExpiry],
		[lease, () => Date.parse(end)]
	] as const) {
		await assert.rejects(
			privateRunArtifactBucket(db, bucket, current, token, time).put(
				receipt(current, 6),
				payload,
				condition
			),
			PrivateRunArtifactLeaseError
		);
	}
	assert.equal(await bucket.head(receipt(current, 6)), null);
	assert.equal((await writes(receipt(current, 6))).results.length, 0);
});

test('keeps an ambiguous request unsettled when R2 rejects the response', async () => {
	const key = receipt(current, 1);
	const broken: Pick<AnalysisSnapshotBucket, 'put'> = {
		put: async () => {
			throw new Error('synthetic interrupted write');
		}
	};
	await assert.rejects(
		privateRunArtifactBucket(db, broken, current, lease, beforeExpiry).put(
			key,
			new ArrayBuffer(1),
			{ sha256: hash, ...condition, httpMetadata: { contentType: 'application/json' } }
		),
		/synthetic interrupted write/
	);
	assert.deepEqual((await writes(key)).results, [{ settled_at: null }]);
});
