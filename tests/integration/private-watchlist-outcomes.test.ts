import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { Bar, Instrument, SignalEvent } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { Miniflare } from 'miniflare';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { readArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { AnalysisBatchStore } from '../../apps/web/src/lib/server/v03/batch.ts';
import { PrivateWatchlistOutcomes } from '../../apps/web/src/lib/server/v03/private-watchlist-outcomes.ts';

const hour = 3_600_000;
const plus = (time: string, hours: number) =>
	new Date(Date.parse(time) + hours * hour).toISOString();
const marketDate = '2026-08-19';
const observedAt = '2026-08-19T08:30:00.000Z';
const publication = '2026-08-20T00:00:00.000Z';
const instrument: Instrument = {
	id: 'jquants:72030',
	provider: 'jquants',
	symbol: '72030',
	name: 'Synthetic listing',
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock'
};
const topix: Instrument = { ...instrument, id: 'jquants:TOPIX', symbol: 'TOPIX', asset: 'index' };

async function migrate(db: D1Database) {
	for (const file of [
		'002_analysis_batch',
		'010_market_import',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'020_analysis_source',
		'021_analysis_scope',
		'025_watchlist_chunk_results',
		'027_private_watchlist_outcomes',
		'028_private_watchlist_evaluations',
		'032_watchlist_rank_values',
		'033_watchlist_ranked_parts',
		'035_watchlist_ranking_index',
		'036_watchlist_publication_reads',
		'037_watchlist_staged_publication_events',
		'039_private_watchlist_cohorts',
		'043_private_watchlist_holdouts',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(new URL(`../../migrations/${file}.sql`, import.meta.url), 'utf8');
		await db.batch(
			(file === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((query) => query.trim())
				.map((query) => db.prepare(query))
		);
	}
}

test('settles 1/5/20/60 outcomes from the first open after publication using frozen visible prices', async () => {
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
		await migrate(db);
		const event: SignalEvent = {
			event_id: 'fixture-72030-1',
			instrument_id: instrument.id,
			strategy_id: 'breakout_20',
			strategy_version: 'test-v1',
			engine_version: 'test',
			data_revision: 'signal-revision',
			event_date: '2026-08-18',
			observed_date: marketDate,
			observed_at: observedAt,
			direction: 'bull',
			score: 82,
			quality_flags: [],
			evidence_ids: []
		};
		const absentEvent = { ...event, event_id: 'fixture-13320-1', instrument_id: 'jquants:13320' };
		const flatInstrument = { ...instrument, id: 'jquants:83060', symbol: '83060' };
		const flatEvent = { ...event, event_id: 'fixture-83060-1', instrument_id: flatInstrument.id };
		const events = [event, absentEvent, flatEvent];
		const eligibleInstrumentIds = events.map(({ instrument_id }) => instrument_id);
		const batch = new AnalysisBatchStore<{ events: SignalEvent[] }>(db, bucket, {
			source: 'private',
			scope: 'watchlist',
			now: () => Date.parse(publication),
			publicationEvents: ({ events }) => events
		});
		const run = await batch.enqueue({
			market: 'JP',
			sessionDate: marketDate,
			inputManifestHash: 'a'.repeat(64),
			inputCutoffAt: observedAt,
			featureVersion: 'test',
			strategyVersion: 'test-v1',
			eligibleInstrumentIds
		});
		const lease = await batch.claim(run.runKey);
		assert.ok(lease);
		assert.equal(
			(
				await batch.finish(run.runKey, lease.leaseToken, {
					completedInstrumentIds: eligibleInstrumentIds,
					candidateCount: events.length,
					result: { events }
				})
			)?.status,
			'complete'
		);
		const sessions = exchangeSessions('JP', marketDate, '2026-12-24')!;
		assert.equal(
			await db
				.prepare(
					'SELECT witnessed_at FROM private_watchlist_publication_witnesses WHERE run_key = ?'
				)
				.bind(run.runKey)
				.first('witnessed_at'),
			publication
		);
		const stock = sessions.map(({ date, closesAt }, i): Bar => {
			const split = i >= 5 ? 0.5 : 1;
			return {
				session: date,
				open: (100 + i) * split,
				high: (103 + i) * split,
				low: (99 + i) * split,
				close: (102 + i) * split,
				volume: 1_000_000,
				basis: 'raw',
				adjustedClose: null,
				availableAt: plus(closesAt, 2),
				revision: `stock:${date}`,
				adjustment: i === 5 ? { kind: 'split', factor: 0.5 } : { kind: 'none', factor: 1 }
			};
		});
		const benchmark = stock.map(({ session, availableAt }): Bar => ({
			session,
			availableAt,
			open: 1000,
			high: 1000,
			low: 1000,
			close: 1000,
			volume: null,
			basis: 'raw',
			adjustedClose: null,
			revision: `topix:${session}`
		}));
		const imports = new MarketImportStore(db, bucket);
		for (const [item, bars] of [
			[instrument, stock],
			[topix, benchmark]
		] as const) {
			// Source snapshots are timed on each session; a rolling evaluation cannot use a later backfill.
			for (const bar of bars.slice(0, 62))
				await imports.save({
					instrument: item,
					bars: [bar],
					from: bar.session,
					to: bar.session,
					observedAt: bar.availableAt,
					requests: 1
				});
		}
		const first = stock[2];
		const correction = {
			...first,
			revision: 'too-late',
			open: 90,
			low: 89,
			availableAt: plus(first.availableAt, 72)
		};
		await imports.save({
			instrument,
			bars: [correction],
			from: first.session,
			to: first.session,
			observedAt: correction.availableAt,
			requests: 1
		});
		const lateSignalClose = {
			...stock[0],
			close: 100,
			revision: 'new-signal-close',
			availableAt: plus(observedAt, 1)
		};
		await imports.save({
			instrument,
			bars: [lateSignalClose],
			from: marketDate,
			to: marketDate,
			observedAt: lateSignalClose.availableAt,
			requests: 1
		});
		const flat = {
			...first,
			revision: 'single-traded-price',
			open: 110,
			high: 110,
			low: 110,
			close: 110
		};
		await imports.save({
			instrument: flatInstrument,
			bars: [flat],
			from: flat.session,
			to: flat.session,
			observedAt: flat.availableAt,
			requests: 1
		});

		let now = Date.parse(plus(sessions[2].closesAt, 47));
		const workspace = new PrivateWatchlistOutcomes(db, bucket, { now: () => now });
		assert.ok(
			(await workspace.list(run.runKey)).every(({ horizons }) =>
				horizons.every(({ status }) => status === 'pending')
			)
		);
		while (await workspace.advance(run.runKey)) {
			/* Plan due checks without acquiring future data. */
		}
		const before = (await workspace.list(run.runKey)).find(
			({ eventId }) => eventId === event.event_id
		)!;
		assert.equal(before.firstPublishedAt, publication);
		assert.equal(before.horizons[0].entryDate, sessions[2].date);
		assert.equal(before.horizons[0].status, 'pending');
		// An exchange-calendar change while the horizon was pending can invalidate its planned date.
		await db
			.prepare(
				'UPDATE private_watchlist_evaluations SET exit_date = ? WHERE event_id = ? AND horizon = 60'
			)
			.bind(sessions[60].date, event.event_id)
			.run();

		now = Date.parse(plus(sessions[61].closesAt, 49));
		const interruptedBucket = new Proxy(bucket, {
			get(target, prop, receiver) {
				if (prop === 'put')
					return async () => {
						throw new Error('Synthetic R2 write failure');
					};
				const value: unknown = Reflect.get(target, prop, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const interrupted = new PrivateWatchlistOutcomes(db, interruptedBucket, { now: () => now });
		await assert.rejects(interrupted.advance(run.runKey), /Synthetic R2 write failure/);
		assert.equal(await workspace.advance(run.runKey), true);
		const stillPending = (await workspace.list(run.runKey)).find(
			({ eventId }) => eventId === absentEvent.event_id
		)!;
		assert.equal(
			stillPending.horizons[0].status,
			'pending',
			'one storage failure must leave other evaluations free to proceed'
		);
		now += hour;
		await Promise.all([workspace.advance(run.runKey), workspace.advance(run.runKey)]);
		for (let step = 0; step < 15 && (await workspace.advance(run.runKey)); step++) {
			/* Drain one due horizon per call. */
		}
		const reports = await workspace.list(run.runKey);
		const { horizons } = reports.find(({ eventId }) => eventId === event.event_id)!;
		assert.equal(
			await db
				.prepare(
					`SELECT count(*) AS total FROM private_watchlist_outcome_witnesses
			WHERE event_id = ? AND evaluated_at >= due_at AND witnessed_at >= evaluated_at`
				)
				.bind(event.event_id)
				.first('total'),
			4
		);
		assert.deepEqual(
			horizons.map(({ status }) => status),
			['completed', 'completed', 'completed', 'completed']
		);
		for (const row of horizons) {
			assert.equal(row.entryDate, sessions[2].date);
			assert.equal(row.exitDate, sessions[1 + row.sessions].date);
			const expected = ((102 + 1 + row.sessions - 102) / 102) * 100;
			assert.ok(Math.abs(row.directionalReturnPct! - expected) < 1e-9);
			assert.ok(Math.abs(row.benchmarkExcessPct! - expected) < 1e-9);
			assert.ok(
				row.closeToClosePct !== null && Math.abs(row.closeToClosePct - expected) < 1e-9,
				'descriptive return uses signal observation date and its original close, including through a split'
			);
		}
		const absent = reports.find(({ eventId }) => eventId === absentEvent.event_id)!;
		assert.ok(
			absent.horizons.every(
				({ status, reason, directionalReturnPct }) =>
					status === 'unfilled' &&
					reason === 'entry_bar_unavailable' &&
					directionalReturnPct === null
			)
		);
		const flatReport = reports.find(({ eventId }) => eventId === flatEvent.event_id)!;
		assert.ok(
			flatReport.horizons.every(
				({ status, reason, directionalReturnPct }) =>
					status === 'unfilled' &&
					reason === 'tradeability_unverified' &&
					directionalReturnPct === null
			)
		);
		const artifact = await db
			.prepare(
				'SELECT artifact_key FROM private_watchlist_evaluations WHERE event_id = ? AND horizon = 60'
			)
			.bind(event.event_id)
			.first<string>('artifact_key');
		assert.ok(artifact);
		const saved = await readArtifact<{ stock: Bar[] }>(bucket, artifact);
		assert.ok(saved.stock.some(({ revision }) => revision === first.revision));
		assert.ok(saved.stock.every(({ revision }) => revision !== 'too-late'));
		assert.equal(saved.stock[0].revision, stock[0].revision);
		assert.equal(await workspace.advance(run.runKey), false);
		assert.equal(await workspace.canAdvance(run.runKey), false);
		assert.deepEqual((await workspace.page(run.runKey, { limit: 50 })).items, reports);
		assert.deepEqual(await workspace.list(run.runKey), reports);
	} finally {
		await runtime.dispose();
	}
});

test('settled outcomes become available at the D1 write, after a queued submission', async (t) => {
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
	await migrate(db);
	const event: SignalEvent = {
		event_id: 'queued-evaluation',
		instrument_id: instrument.id,
		strategy_id: 'breakout_20',
		strategy_version: 'test-v1',
		engine_version: 'test',
		data_revision: 'signal-revision',
		event_date: '2026-08-18',
		observed_date: marketDate,
		observed_at: observedAt,
		direction: 'bull',
		score: 82,
		quality_flags: [],
		evidence_ids: []
	};
	await db
		.prepare('INSERT INTO private_watchlist_signals VALUES (?, ?, ?, ?, ?, ?, ?)')
		.bind(
			event.event_id,
			instrument.id,
			'first-run',
			publication,
			JSON.stringify(event),
			'a',
			marketDate
		)
		.run();
	let cutoff = '';
	const delayedDb = new Proxy(db, {
		get(target, property, receiver) {
			if (property === 'prepare') {
				return (sql: string) => {
					const statement = target.prepare(sql);
					if (!sql.includes('SET status = ?1, outcome_json = ?2, artifact_key = ?3'))
						return statement;
					return {
						bind(...values: unknown[]) {
							const bound = statement.bind(...values);
							return {
								async run() {
									const beforeWrite = await target
										.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS cutoff")
										.first<string>('cutoff');
									assert.ok(beforeWrite);
									cutoff = beforeWrite;
									await setTimeout(25);
									return bound.run();
								}
							};
						}
					};
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const outcomes = new PrivateWatchlistOutcomes(delayedDb, bucket);
	assert.equal(await outcomes.advance(), true, 'plan the evaluation horizons');
	assert.equal(await outcomes.advance(), true, 'settle the first due horizon');
	assert.ok(cutoff);
	const outcome = await db
		.prepare(
			`SELECT status, evaluated_at AS evaluatedAt, evaluated_at <= ? AS visibleAtCutoff
			FROM private_watchlist_evaluations WHERE event_id = ? AND horizon = 1`
		)
		.bind(cutoff, event.event_id)
		.first<{ status: string; evaluatedAt: string; visibleAtCutoff: number }>();
	assert.equal(outcome?.status, 'unfilled');
	assert.equal(outcome.visibleAtCutoff, 0, 'an earlier cutoff must not see a later D1 write');
	assert.ok(outcome.evaluatedAt > cutoff);
});

test('seeks exact runs in stable order and finds missing outcomes outside the visible page', async (t) => {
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
	await migrate(db);
	const event = (id: string, instrumentId: string): SignalEvent => ({
		event_id: id,
		instrument_id: instrumentId,
		strategy_id: 'breakout_20',
		strategy_version: 'test-v1',
		engine_version: 'test',
		data_revision: 'first-revision',
		event_date: marketDate,
		observed_date: marketDate,
		observed_at: observedAt,
		direction: 'bull',
		score: 83,
		quality_flags: [],
		evidence_ids: []
	});
	const first = event('same-first', 'jquants:10000');
	const sibling = event('same-second', 'jquants:10000');
	const middle = event('middle', 'jquants:50000');
	const last = event('off-page', 'jquants:99000');
	const other = event('only-other-run', 'jquants:90000');
	let now = Date.parse(publication);
	const batch = new AnalysisBatchStore<{ events: SignalEvent[] }>(db, bucket, {
		source: 'private',
		scope: 'watchlist',
		now: () => now,
		publicationEvents: ({ events }) => events
	});
	async function publish(manifest: string, events: SignalEvent[], featureVersion: string) {
		const instrumentIds = [...new Set(events.map(({ instrument_id }) => instrument_id))];
		const run = await batch.enqueue({
			market: 'JP',
			sessionDate: marketDate,
			inputManifestHash: manifest.repeat(64),
			inputCutoffAt: observedAt,
			featureVersion,
			strategyVersion: 'test-v1',
			eligibleInstrumentIds: instrumentIds
		});
		const lease = await batch.claim(run.runKey);
		assert.ok(lease);
		assert.equal(
			(
				await batch.finish(run.runKey, lease.leaseToken, {
					completedInstrumentIds: instrumentIds,
					candidateCount: instrumentIds.length,
					result: { events }
				})
			)?.status,
			'complete'
		);
		return run.runKey;
	}
	const firstRun = await publish('b', [last, sibling, middle, first], 'test');
	now += hour;
	const otherRun = await publish(
		'c',
		[
			other,
			{
				...first,
				engine_version: 'test-v2',
				data_revision: 'later-revision',
				observed_date: '2026-08-20'
			}
		],
		'test-v2'
	);
	const outcomes = new PrivateWatchlistOutcomes(db, bucket, { now: () => now });
	const finish = db.prepare(`INSERT INTO private_watchlist_evaluations (
		event_id, horizon, calendar_coverage, status, outcome_json, artifact_key, evaluated_at
	) VALUES (?, ?, 'fixture', 'missing', ?, 'fixture/archive', ?)`);
	await db.batch(
		[first, sibling, middle, last, other].flatMap(({ event_id }) =>
			(event_id === last.event_id ? [1, 5, 20] : [1, 5, 20, 60]).map((sessions) =>
				finish.bind(
					event_id,
					sessions,
					JSON.stringify({ sessions, status: 'missing' }),
					publication
				)
			)
		)
	);
	const front = await outcomes.page(firstRun, { limit: 2 });
	assert.deepEqual(
		front.items.map(({ eventId }) => eventId),
		[first.event_id, sibling.event_id]
	);
	assert.equal(front.prevCursor, null);
	assert.deepEqual(front.nextCursor, {
		instrumentId: sibling.instrument_id,
		eventId: sibling.event_id
	});
	assert.ok(
		front.items.every(({ horizons }) => horizons.every(({ status }) => status === 'missing'))
	);
	assert.equal(await outcomes.canAdvance(firstRun), true);
	const tail = await outcomes.page(firstRun, { after: front.nextCursor!, limit: 2 });
	assert.deepEqual(
		tail.items.map(({ eventId }) => eventId),
		[middle.event_id, last.event_id]
	);
	assert.deepEqual(tail.prevCursor, {
		instrumentId: middle.instrument_id,
		eventId: middle.event_id
	});
	assert.equal(tail.nextCursor, null);
	assert.deepEqual(
		await outcomes.page(firstRun, {
			after: { instrumentId: last.instrument_id, eventId: last.event_id },
			limit: 2
		}),
		{ items: [], prevCursor: null, nextCursor: null }
	);
	assert.deepEqual(
		tail.items[1].horizons.map(({ sessions, status }) => ({ sessions, status })),
		[
			{ sessions: 1, status: 'missing' },
			{ sessions: 5, status: 'missing' },
			{ sessions: 20, status: 'missing' },
			{ sessions: 60, status: 'pending' }
		]
	);
	assert.deepEqual(await outcomes.page(firstRun, { before: tail.prevCursor!, limit: 2 }), front);
	const singleBackward = await outcomes.page(firstRun, { before: tail.prevCursor!, limit: 1 });
	assert.deepEqual(
		singleBackward.items.map(({ eventId }) => eventId),
		[sibling.event_id]
	);
	assert.deepEqual(singleBackward.prevCursor, front.nextCursor);
	assert.deepEqual(singleBackward.nextCursor, front.nextCursor);
	const otherPage = await outcomes.page(otherRun, { limit: 5 });
	assert.deepEqual(
		otherPage.items.map(({ eventId }) => eventId),
		[first.event_id, other.event_id]
	);
	assert.deepEqual(otherPage.items[0], front.items[0]);
	assert.equal(otherPage.items[0].firstRunKey, firstRun);
	assert.equal(otherPage.items[0].firstPublishedAt, publication);
	assert.equal(await outcomes.canAdvance(otherRun), false);
	await assert.rejects(outcomes.page(otherRun, { after: front.nextCursor!, limit: 2 }), {
		status: 400,
		code: 'outcome_cursor'
	});
	await assert.rejects(
		outcomes.page(firstRun, { after: front.nextCursor!, before: tail.prevCursor!, limit: 2 }),
		{ status: 400, code: 'outcome_cursor' }
	);
	await assert.rejects(outcomes.page(firstRun, { limit: 51 }), {
		status: 400,
		code: 'outcome_cursor'
	});
	await assert.rejects(
		outcomes.page(firstRun, {
			after: { instrumentId: middle.instrument_id, eventId: '' },
			limit: 2
		}),
		{
			status: 400,
			code: 'outcome_cursor'
		}
	);
	await assert.rejects(outcomes.page('e'.repeat(64), { limit: 1 }), {
		status: 404,
		code: 'outcome_publication'
	});
	await assert.rejects(outcomes.canAdvance('e'.repeat(64)), {
		status: 404,
		code: 'outcome_publication'
	});
	assert.equal(await outcomes.advance(otherRun), false);
	assert.equal(await outcomes.advance(firstRun), true);
	const repaired = await outcomes.page(firstRun, { after: tail.prevCursor!, limit: 1 });
	assert.equal(repaired.items[0].horizons[3].status, 'pending');
	assert.ok(repaired.items[0].horizons[3].entryDate);
	assert.equal(await outcomes.advance(firstRun), false);
});
