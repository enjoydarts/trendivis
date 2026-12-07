import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import {
	readArtifact,
	sha256,
	writeArtifact
} from '../../apps/web/src/lib/server/v03/artifacts.ts';
import type {
	PrivateCohortSettings,
	PrivateCohortSourceEvent
} from '../../apps/web/src/lib/server/v03/private-watchlist-cohorts.ts';
import { PrivateWatchlistWalkForward } from '../../apps/web/src/lib/server/v03/private-watchlist-walk-forward.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB'],
	r2Buckets: ['HISTORY']
});
const start = '2025-01-06';
const end = '2025-10-31';
const asOf = '2026-02-01T08:00:00.000Z';
const clock = Date.parse('2026-02-02T08:00:00.000Z');
let db: D1Database;
let bucket: R2Bucket;

before(async () => {
	db = await runtime.getD1Database('DB');
	({ HISTORY: bucket } = await runtime.getBindings<{ HISTORY: R2Bucket }>());
	for (const name of [
		'002_analysis_batch',
		'027_private_watchlist_outcomes',
		'039_private_watchlist_cohorts',
		'055_private_watchlist_walk_forward'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		const statements = name.startsWith('055') ? sql.trim().split(/\n\s*\n/) : sql.split(';');
		await db.batch(statements.filter((entry) => entry.trim()).map((entry) => db.prepare(entry)));
	}
});
after(async () => runtime.dispose());

const at = (time: string, minutes: number) =>
	new Date(Date.parse(time) + minutes * 60_000).toISOString();

function witness(index: number, id: string): PrivateCohortSourceEvent {
	const days = exchangeSessions('JP', start, end)!;
	const last = days.at(index)!;
	const next = days.at(index + 1)!;
	const publishedAt = at(last.closesAt, 120);
	const dueAt = at(next.closesAt, 130);
	return {
		eventId: id,
		score: 76,
		instrumentId: 'jquants:72030',
		firstRunKey: 'a'.repeat(64),
		firstPublishedAt: publishedAt,
		firstSessionDate: last.date,
		inputManifestHash: 'b'.repeat(64),
		inputCutoffAt: at(last.closesAt, 100),
		featureVersion: 'fixture-features',
		strategyId: 'breakout_20',
		strategyVersion: 'fixture-strategy',
		engineVersion: 'fixture-engine',
		dataRevision: 'fixture-prices',
		direction: 'bull',
		eventDate: last.date,
		observedDate: last.date,
		observedAt: at(last.closesAt, 100),
		publicationWitness: {
			witnessedAt: at(publishedAt, 1),
			publishedAt,
			manifestHash: 'b'.repeat(64),
			snapshotHash: 'c'.repeat(64)
		},
		outcomes: [
			{
				sessions: 1,
				status: 'completed',
				reason: null,
				entryDate: next.date,
				exitDate: next.date,
				dueAt,
				evaluatedAt: at(dueAt, 1),
				witnessedAt: at(dueAt, 2),
				calendarCoverage: 'synthetic JP',
				artifactKey: 'synthetic outcome artifact',
				directionalReturnPct: 3,
				benchmarkExcessPct: 2,
				closeToClosePct: 5,
				mfePct: 4,
				maePct: -1
			}
		]
	};
}

async function savedParent(
	options: Partial<PrivateCohortSettings> = {},
	events: PrivateCohortSourceEvent[] = [],
	version = 3
) {
	const settings: PrivateCohortSettings = {
		from: start,
		to: end,
		asOf,
		direction: 'all',
		scoreThreshold: 70,
		costBps: 8,
		slippageBps: 4,
		...options
	};
	const source = await writeArtifact(bucket, 'private/watchlist/cohorts/source', {
		version,
		events
	});
	const id = await sha256(
		new TextEncoder().encode(
			JSON.stringify({
				version,
				settings,
				sourceHash: source.hash
			})
		)
	);
	const report = await writeArtifact(bucket, 'private/watchlist/cohorts/report', {
		version: version === 3 ? 2 : version,
		id,
		settings,
		eventCount: events.length,
		sourceHash: source.hash,
		cohorts: [],
		versions: [],
		offlineMock: {
			timelySupportive: 0,
			timelyOther: 0,
			late: 0,
			unverifiedEntry: 0,
			noVerifiedReview: 0
		}
	});
	await db
		.prepare(
			`INSERT INTO private_watchlist_cohorts
		(id, created_at, settings_json, event_count, source_hash, source_key, report_key)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
		)
		.bind(
			id,
			new Date(clock).toISOString(),
			JSON.stringify(settings),
			events.length,
			source.hash,
			source.key,
			report.key
		)
		.run();
	return { id, sourceHash: source.hash };
}

test('pins one plan first, then attaches one immutable evaluation across concurrent retries', async () => {
	const source = await savedParent({}, [
		witness(-41, 'synthetic-validation'),
		witness(-15, 'synthetic-terminal')
	]);
	const service = new PrivateWatchlistWalkForward(db, bucket, () => clock);
	assert.equal(await service.getPlan(source.id), null);
	const [first, concurrent] = await Promise.all([
		service.createPlan(source.id),
		service.createPlan(source.id)
	]);
	assert.deepEqual(concurrent, first);
	assert.equal(first.parentId, source.id);
	assert.equal(first.sourceHash, source.sourceHash);
	assert.equal(first.report, null);
	assert.match(first.calendarHash, /^[0-9a-f]{64}$/);
	assert.deepEqual(await service.getPlan(source.id), first);
	const before = await db
		.prepare(
			'SELECT id, plan_key, report_key FROM private_watchlist_walk_forward_plans WHERE parent_id = ?'
		)
		.bind(source.id)
		.all<{ id: string; plan_key: string; report_key: string | null }>();
	assert.equal(before.results.length, 1);
	assert.equal(before.results[0].report_key, null);

	const later = new PrivateWatchlistWalkForward(db, bucket, () => clock + 60_000);
	const [evaluated, repeated] = await Promise.all([
		later.evaluate(source.id, first.id),
		service.evaluate(source.id, first.id)
	]);
	assert.deepEqual(evaluated, repeated);
	assert.equal(evaluated.createdAt, first.createdAt);
	assert.deepEqual(evaluated.plan, first.plan);
	assert.ok(evaluated.report);
	assert.deepEqual(evaluated.report.plan, first.plan);
	assert.equal(evaluated.report.evidence.verified, 2);
	const pooled = evaluated.report.validation[0];
	const terminal = evaluated.report.folds.at(-1)!;
	assert.equal(pooled.eventCount, 1);
	assert.equal(terminal.window.kind, 'terminal');
	assert.equal(terminal.forward[0].eventCount, 1);
	assert.equal(pooled.horizons[0].completed, 1);
	assert.equal(pooled.horizons[0].meanNetPct, 2.88);
	assert.equal(terminal.forward[0].horizons[0].meanNetPct, 2.88);
	assert.deepEqual(await later.createPlan(source.id), evaluated);
	assert.deepEqual(await service.getPlan(source.id, first.id), evaluated);

	const stored = await db
		.prepare('SELECT plan_key,report_key FROM private_watchlist_walk_forward_plans WHERE id = ?')
		.bind(first.id)
		.first<{ plan_key: string; report_key: string }>();
	assert.equal(stored?.plan_key, before.results[0].plan_key);
	const saved = await readArtifact<{ report: unknown }>(bucket, stored!.report_key);
	assert.deepEqual(saved.report, evaluated.report);
	await assert.rejects(
		db
			.prepare('UPDATE private_watchlist_walk_forward_plans SET report_key = NULL WHERE id = ?')
			.bind(first.id)
			.run(),
		/immutable/
	);
});

test('rejects a missing or wrong parent, short and legacy sources, and altered plan bytes', async () => {
	const service = new PrivateWatchlistWalkForward(db, bucket, () => clock);
	await assert.rejects(service.createPlan('f'.repeat(64)), {
		status: 404,
		code: 'private_walk_forward_parent'
	});
	const short = await savedParent({ from: '2025-10-20' });
	await assert.rejects(service.createPlan(short.id), {
		status: 422,
		code: 'private_walk_forward_range'
	});
	const premature = await savedParent({ asOf: '2025-10-31T04:00:00.000Z' });
	await assert.rejects(service.createPlan(premature.id), {
		status: 422,
		code: 'private_walk_forward_range'
	});
	const legacy = await savedParent({ direction: 'bear' }, [], 2);
	await assert.rejects(service.createPlan(legacy.id), {
		status: 422,
		code: 'private_walk_forward_legacy_source'
	});

	const source = await savedParent({ direction: 'bull' });
	const plan = await service.createPlan(source.id);
	assert.equal(await service.getPlan(short.id, plan.id), null);
	await assert.rejects(service.evaluate(short.id, plan.id), {
		status: 404,
		code: 'private_walk_forward_plan'
	});
	const metadata = await db
		.prepare('SELECT settings_json FROM private_watchlist_cohorts WHERE id = ?')
		.bind(source.id)
		.first<{ settings_json: string }>();
	await db
		.prepare(
			"UPDATE private_watchlist_cohorts SET settings_json = json_set(settings_json,'$.costBps',10) WHERE id = ?"
		)
		.bind(source.id)
		.run();
	await assert.rejects(service.evaluate(source.id, plan.id), /frozen calendar and settings/);
	await db
		.prepare('UPDATE private_watchlist_cohorts SET settings_json = ? WHERE id = ?')
		.bind(metadata!.settings_json, source.id)
		.run();
	assert.equal((await service.getPlan(source.id, plan.id))?.report, null);

	const row = await db
		.prepare('SELECT plan_key FROM private_watchlist_walk_forward_plans WHERE id = ?')
		.bind(plan.id)
		.first<{ plan_key: string }>();
	const corrupt = new Blob(['{}']).stream().pipeThrough(new CompressionStream('gzip'));
	await bucket.put(row!.plan_key, await new Response(corrupt).arrayBuffer());
	await assert.rejects(service.getPlan(source.id, plan.id), /corrupted/i);
});
