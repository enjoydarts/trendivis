import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	ANALYSIS_PREFIX,
	readArtifact,
	writeArtifact
} from '../apps/web/src/lib/server/v03/artifacts.ts';
import { OFFLINE_FEATURE_VERSION } from '../apps/web/src/lib/server/v03/fixture.ts';
import { chunkedWatchlistManifestScope } from '../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';
import { WatchlistChunkResultStore } from '../apps/web/src/lib/server/v03/watchlist-chunk-results.ts';
import { watchlistRankWaveSize } from '../apps/web/src/lib/server/v03/watchlist-rank-store.ts';
import { WatchlistReceiptOutcomeStore } from '../apps/web/src/lib/server/v03/watchlist-receipt-outcomes.ts';
import { WatchlistRankingIndex } from '../apps/web/src/lib/server/v03/watchlist-ranking-index.ts';
import { WatchlistAnalysisWorkspace } from '../apps/web/src/lib/server/v03/watchlist-workspace.ts';
import {
	finalizeV03Market,
	mergeV03RankedChunks,
	V03_ANALYSIS_CONFIG
} from '../packages/core/src/index.ts';
import {
	calendar,
	makeStagedFixture,
	observedAt,
	session
} from './analysis-watchlist-benchmark-fixture.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const failureReason = 'feature_input_invalid';

function meteredStorage(db, bucket) {
	let active;
	let concurrentR2 = 0;
	const unwrapped = new WeakMap();
	function recordD1(result) {
		if (!active || !result?.meta) return;
		const { rows_read, rows_written } = result.meta;
		active.d1.statementsWithRowMetadata++;
		active.d1.rowsRead += rows_read ?? 0;
		active.d1.rowsWritten += rows_written ?? 0;
	}
	function statement(native) {
		const result = {
			bind(...values) {
				if (active) {
					active.d1.maxBoundParameters = Math.max(active.d1.maxBoundParameters, values.length);
					for (const value of values) {
						if (typeof value === 'string') {
							active.d1.maxBoundTextBytes = Math.max(
								active.d1.maxBoundTextBytes,
								Buffer.byteLength(value)
							);
						}
					}
				}
				return statement(native.bind(...values));
			}
		};
		for (const method of ['all', 'first', 'run', 'raw']) {
			result[method] = async (...args) => {
				if (active) active.d1.calls[method]++;
				const value = await native[method](...args);
				recordD1(value);
				return value;
			};
		}
		unwrapped.set(result, native);
		return result;
	}
	const meteredDb = {
		prepare: (sql) => statement(db.prepare(sql)),
		async batch(statements) {
			if (active) active.d1.calls.batch++;
			const results = await db.batch(statements.map((entry) => unwrapped.get(entry)));
			for (const result of results) recordD1(result);
			return results;
		}
	};
	const meteredBucket = Object.fromEntries(
		['get', 'put', 'head', 'delete', 'list'].map((method) => [
			method,
			async (...args) => {
				if (!active) return bucket[method](...args);
				const { r2 } = active;
				r2.calls[method]++;
				r2.peakConcurrentCalls = Math.max(r2.peakConcurrentCalls, ++concurrentR2);
				try {
					const result = await bucket[method](...args);
					if (method === 'get') r2.readObjectBytes += result?.size ?? 0;
					if (method === 'put') r2.writtenObjectBytes += result?.size ?? 0;
					return result;
				} finally {
					concurrentR2--;
				}
			}
		])
	);
	return {
		db: meteredDb,
		bucket: meteredBucket,
		async measure(operation) {
			assert.equal(active, undefined);
			const started = performance.now();
			const cpuStarted = process.cpuUsage();
			const metrics = {
				d1: {
					calls: { all: 0, first: 0, run: 0, raw: 0, batch: 0 },
					statementsWithRowMetadata: 0,
					rowsRead: 0,
					rowsWritten: 0,
					maxBoundParameters: 0,
					maxBoundTextBytes: 0
				},
				r2: {
					calls: { get: 0, put: 0, head: 0, delete: 0, list: 0 },
					readObjectBytes: 0,
					writtenObjectBytes: 0,
					peakConcurrentCalls: 0
				}
			};
			active = metrics;
			try {
				const value = await operation();
				const cpu = process.cpuUsage(cpuStarted);
				return {
					value,
					metrics: {
						...metrics,
						wallMs: Math.round(performance.now() - started),
						nodeCpuMs: Math.round((cpu.user + cpu.system) / 1000),
						nodeRssBytesAfter: process.memoryUsage().rss
					}
				};
			} finally {
				active = undefined;
			}
		}
	};
}

async function saveReceipt(bucket, checkpoints, run, lease, part, failedInstrumentId) {
	const { partIndex, instruments, chunk } = part;
	const failed = failedInstrumentId !== undefined;
	const receipt = await writeArtifact(
		bucket,
		`private/watchlist/chunks/${run.runKey}/${partIndex}`,
		{
			version: 1,
			runKey: run.runKey,
			manifestHash: run.inputManifestHash,
			partIndex,
			instruments,
			chunk: failed
				? { ...chunk, instruments: chunk.instruments.filter(({ id }) => id !== failedInstrumentId) }
				: chunk,
			historyKey: `benchmark://metadata-only/features/${partIndex}`,
			partitions: [],
			failures: failed ? { [failedInstrumentId]: failureReason } : {}
		}
	);
	const saved = await checkpoints.save(
		run.runKey,
		lease.leaseToken,
		partIndex,
		receipt.hash,
		failed
	);
	assert.equal(saved.status, 'saved');
	return saved.part;
}

async function stage({ workspace, db, bucket }, fixture, partSize, failedPartIndex) {
	const calendarHash = digest(JSON.stringify(calendar.map(({ date }) => date)));
	const ref = (kind, { id }) => ({
		kind,
		instrumentId: id,
		hash: digest(`staged-ref-v1:${id}`),
		observedAt,
		calendarHash
	});
	const manifest = {
		version: 2,
		market: 'JP',
		session,
		asOf: observedAt,
		strategy: V03_ANALYSIS_CONFIG,
		benchmark: { instrument: fixture.benchmark, ref: ref('benchmark', fixture.benchmark) },
		requestedInstrumentIds: fixture.stocks.map(({ id }) => id),
		exclusions: [],
		parts: []
	};
	for (let offset = 0; offset < fixture.stocks.length; offset += partSize) {
		manifest.parts.push(
			fixture.stocks.slice(offset, offset + partSize).map((stock) => ref('stock', stock))
		);
	}
	const artifact = await writeArtifact(bucket, chunkedWatchlistManifestScope, manifest);
	const run = await workspace.batch.enqueue({
		market: 'JP',
		sessionDate: session,
		inputManifestHash: artifact.hash,
		manifestKey: artifact.key,
		inputCutoffAt: observedAt,
		featureVersion: OFFLINE_FEATURE_VERSION,
		strategyVersion: manifest.strategy.version,
		eligibleInstrumentIds: manifest.requestedInstrumentIds
	});
	const lease = await workspace.batch.claim(run.runKey);
	assert.ok(lease);
	const checkpoints = new WatchlistChunkResultStore(db);
	const receiptHashes = [];
	let failedPart;
	for (const part of fixture.parts()) {
		const { partIndex } = part;
		if (partIndex > 0 && partIndex % 64 === 0)
			assert.ok(await workspace.batch.heartbeat(run.runKey, lease.leaseToken));
		const member = partIndex === failedPartIndex ? part.instruments[0].id : undefined;
		const receipt = await saveReceipt(bucket, checkpoints, run, lease, part, member);
		if (member !== undefined) failedPart = { part, member };
		receiptHashes.push(receipt.artifactHash);
	}
	assert.ok(failedPart);
	assert.ok(
		failedPart.part.instruments.length > 1,
		'A mixed receipt needs a retained successful member'
	);
	const input = await workspace.inputForLease(run.runKey, lease.leaseToken);
	assert.equal(input.part, null);
	assert.equal(input.partCount, manifest.parts.length);
	return { run, lease, artifact, receiptHashes, failedPart };
}

async function assertUnpublished({ workspace, db }, runKey) {
	assert.equal(await workspace.batch.getPublished('JP', session), null);
	assert.equal(await new WatchlistRankingIndex(db).page(runKey, null, 0, 1), null);
	const scope = await db
		.prepare(
			`SELECT
		(SELECT count(*) FROM private_watchlist_signals WHERE first_run_key = ?1) AS signals,
		(SELECT count(*) FROM private_watchlist_run_signals WHERE run_key = ?1) AS links,
		(SELECT count(*) FROM private_watchlist_outcome_entries WHERE run_key = ?1) AS outcomes`
		)
		.bind(runKey)
		.first();
	assert.deepEqual(scope, { signals: 0, links: 0, outcomes: 0 });
}

async function finishPartial(meter, bindings, staged, report) {
	const { workspace, db } = bindings;
	const { run, lease, artifact, failedPart } = staged;
	const request = {
		finalization: 'incremental',
		partialSummary: true,
		manifestHash: artifact.hash,
		leaseToken: lease.leaseToken
	};
	const partial = {
		attempt: 1,
		failedPartIndex: failedPart.part.partIndex,
		failedInstrumentId: failedPart.member,
		waves: []
	};
	report.partial = partial;
	const start = performance.now();
	let completed = 0;
	while (completed < report.partCount) {
		assert.ok(await workspace.batch.heartbeat(run.runKey, lease.leaseToken));
		const wave = await meter.measure(() =>
			workspace.complete(run.runKey, lease.leaseToken, request)
		);
		const next = Math.min(completed + watchlistRankWaveSize, report.partCount);
		assert.deepEqual(wave.value, {
			state: 'finalizing',
			phase: 'partial_summary',
			manifestHash: artifact.hash,
			partCount: report.partCount,
			completedParts: next
		});
		assert.equal(
			wave.metrics.r2.calls.get,
			next - completed + 1,
			'one manifest and at most four old receipts'
		);
		assert.equal(wave.metrics.r2.calls.put, 0);
		partial.waves.push({
			phase: wave.value.phase,
			completedParts: next,
			increment: next - completed,
			metrics: wave.metrics
		});
		completed = next;
	}
	await assertUnpublished(bindings, run.runKey);
	const summaries = await db
		.prepare(
			`SELECT count(*) AS parts, sum(member_count) AS members,
		sum(failed_count) AS failures FROM watchlist_receipt_outcome_summaries WHERE run_key = ? AND attempt = 1`
		)
		.bind(run.runKey)
		.first();
	assert.deepEqual(summaries, { parts: report.partCount, members: report.symbols, failures: 1 });
	assert.ok(await workspace.batch.heartbeat(run.runKey, lease.leaseToken));
	const finished = await meter.measure(() =>
		workspace.complete(run.runKey, lease.leaseToken, request)
	);
	assert.equal(finished.value.status, 'partial');
	assert.equal(finished.value.attempts, 1);
	assert.equal(finished.value.completedCount, report.symbols - 1);
	assert.equal(finished.value.failedCount, 1);
	assert.equal(finished.value.candidateCount, 0);
	assert.deepEqual(finished.value.failures, { [failedPart.member]: failureReason });
	assert.equal(finished.metrics.r2.calls.get, 1, 'partial terminal reads only the manifest');
	assert.equal(finished.metrics.r2.calls.put, 1, 'partial terminal writes only the descriptor');
	const descriptor = (await workspace.batch.getResult(run.runKey))?.result;
	assert.deepEqual(descriptor, {
		format: 'watchlist-partial-v1',
		manifestHash: artifact.hash,
		partCount: report.partCount,
		attempt: 1
	});
	await assertUnpublished(bindings, run.runKey);
	Object.assign(partial, {
		elapsedMs: Math.round(performance.now() - start),
		summaries,
		descriptor,
		completedCount: finished.value.completedCount,
		failedCount: finished.value.failedCount,
		failures: finished.value.failures,
		terminalMetrics: finished.metrics
	});
}

async function retryFailedPart({ workspace, db, bucket }, staged, partCount) {
	const { run, lease, failedPart, receiptHashes } = staged;
	const queued = await workspace.batch.retry(run.runKey);
	assert.equal(queued?.status, 'queued');
	assert.ok(queued.retryAfterAt);
	const wait = performance.now();
	await sleep(Math.max(0, Date.parse(queued.retryAfterAt) - Date.now()) + 100);
	const backoffMs = Math.round(performance.now() - wait);
	const replacement = await workspace.batch.claim(run.runKey);
	assert.equal(replacement?.run.attempts, 2);
	assert.notEqual(replacement.leaseToken, lease.leaseToken);
	assert.equal(replacement.run.inputManifestHash, run.inputManifestHash);
	const checkpoints = new WatchlistChunkResultStore(db);
	const partIndex = failedPart.part.partIndex;
	assert.equal(
		await checkpoints.nextUnfinished(run.runKey, replacement.run.attempts, partCount),
		partIndex
	);
	assert.deepEqual(
		(await checkpoints.list(run.runKey, replacement.run.attempts)).map(
			({ artifactHash }) => artifactHash
		),
		receiptHashes.filter((_, index) => index !== partIndex)
	);
	const recorded = await saveReceipt(bucket, checkpoints, run, replacement, failedPart.part);
	const effects = new WatchlistReceiptOutcomeStore(db);
	const ids = failedPart.part.instruments.map(({ id }) => id);
	await effects.stage(run.runKey, recorded, {
		expectedInstrumentIds: ids,
		completedInstrumentIds: ids,
		failures: {}
	});
	assert.equal((await workspace.inputForLease(run.runKey, replacement.leaseToken)).part, null);
	const canonical = await checkpoints.list(run.runKey, replacement.run.attempts);
	assert.deepEqual(
		canonical.map(({ attempt }) => attempt),
		receiptHashes.map((_, index) => (index === partIndex ? 2 : 1))
	);
	const finalHashes = receiptHashes.map((hash, index) =>
		index === partIndex ? recorded.artifactHash : hash
	);
	assert.deepEqual(
		canonical.map(({ artifactHash }) => artifactHash),
		finalHashes
	);
	const retainedFailure = await db
		.prepare(
			`SELECT receipt.failed, receipt.artifact_sha256 AS artifactHash,
		member.failure_reason AS failureReason FROM watchlist_chunk_results AS receipt
		JOIN watchlist_receipt_instrument_outcomes AS member USING (run_key, part_index, attempt)
		WHERE receipt.run_key = ? AND receipt.part_index = ? AND receipt.attempt = 1 AND member.instrument_id = ?`
		)
		.bind(run.runKey, partIndex, failedPart.member)
		.first();
	assert.deepEqual(retainedFailure, {
		failed: 1,
		artifactHash: receiptHashes[partIndex],
		failureReason
	});
	return { replacement, finalHashes, backoffMs, partIndex };
}

async function audit({ db, bucket }, fixture, staged) {
	const { run, receiptHashes } = staged;
	const ranked = await db
		.prepare(
			`SELECT part_index AS partIndex, receipt_sha256 AS receiptHash, artifact_sha256 AS artifactHash
		FROM watchlist_ranked_parts WHERE run_key = ? ORDER BY part_index`
		)
		.bind(run.runKey)
		.all();
	assert.deepEqual(
		ranked.results.map(({ receiptHash }) => receiptHash),
		receiptHashes
	);
	const valueCount = await db
		.prepare('SELECT count(*) AS count FROM watchlist_rank_values WHERE run_key = ?')
		.bind(run.runKey)
		.first('count');
	assert.equal(valueCount, fixture.stocks.length);
	const shards = [];
	for (const { partIndex, receiptHash, artifactHash } of ranked.results) {
		const key = `${ANALYSIS_PREFIX}private/watchlist/ranked-parts/${run.runKey}/${partIndex}/${artifactHash}.json.gz`;
		const stored = await readArtifact(bucket, key);
		assert.equal(stored.runKey, run.runKey);
		assert.equal(stored.manifestHash, staged.artifact.hash);
		assert.equal(stored.receiptHash, receiptHash);
		assert.equal(stored.partIndex, partIndex);
		assert.deepEqual(stored.partitions, []);
		shards.push(stored.ranked);
	}
	const oracle = finalizeV03Market(Array.from(fixture.parts(), ({ chunk }) => chunk));
	const merged = mergeV03RankedChunks(shards[0].context, shards);
	assert.deepEqual(merged, oracle);
	assert.equal(merged.instruments.length, valueCount);
	const relativeSignals = merged.events.filter(
		({ strategy_id }) => strategy_id === 'relative_strength'
	).length;
	const momentumSignals = merged.events.filter(
		({ strategy_id }) => strategy_id === 'momentum'
	).length;
	if (valueCount >= 100) assert.ok(relativeSignals > 0 && momentumSignals > 0);
	return {
		merged,
		rankValues: valueCount,
		rankedShards: shards.length,
		relativeSignals,
		momentumSignals
	};
}

async function auditCompactRows(db, runKey, fixture, rankings) {
	const instruments = new Map(fixture.stocks.map((stock) => [stock.id, stock]));
	const limit = 100;
	const counts = {};
	for (const direction of [null, 'bull', 'bear', 'conflict']) {
		const expected = direction ? rankings.filter((row) => row.direction === direction) : rankings;
		const sql = `SELECT rank, payload_json FROM watchlist_ranking_rows
			WHERE run_key = ?1 AND rank > ?2 ${direction ? 'AND direction = ?4' : ''}
			ORDER BY rank LIMIT ?3`;
		const statement = db.prepare(sql);
		let after = 0;
		let checked = 0;
		for (;;) {
			const page = await statement
				.bind(runKey, after, limit, ...(direction ? [direction] : []))
				.all();
			const rows = page.results.map(({ rank, payload_json }) => {
				const { instrument, ranking } = JSON.parse(payload_json);
				return { instrument, ranking: { ...ranking, rank } };
			});
			assert.deepEqual(
				rows,
				expected.slice(checked, checked + limit).map((ranking) => ({
					instrument: instruments.get(ranking.instrument_id),
					ranking
				}))
			);
			checked += rows.length;
			if (rows.length < limit) break;
			after = rows.at(-1).ranking.rank;
		}
		assert.equal(checked, expected.length);
		counts[direction ?? 'all'] = checked;
	}
	return { exact: true, pageLimit: limit, counts };
}

export async function runStagedBenchmark(db, bucket, report, save) {
	const fixture = makeStagedFixture(report.symbols, report.partSize);
	const meter = meteredStorage(db, bucket);
	const workspace = new WatchlistAnalysisWorkspace(meter.db, meter.bucket);
	const bindings = { workspace, db: meter.db, bucket: meter.bucket };
	report.stagedScope = {
		generatedRawPriceRows: 0,
		fullFeatureHistories: 0,
		parquetReferences: 0,
		providerRequests: 0,
		dockerCalculations: 0,
		usesWorkerHttp: false,
		peakRssScope: 'Node harness only',
		d1RowScope: 'Only results exposing statement metadata'
	};
	const failedPartIndex = Math.min(
		report.failedIndex,
		Math.floor(report.symbols / report.partSize) - 1
	);
	const staged = await meter.measure(() =>
		stage(bindings, fixture, report.partSize, failedPartIndex)
	);
	const { run, artifact } = staged.value;
	assert.equal(staged.value.receiptHashes.length, report.partCount);
	report.staged = {
		run: run.runKey,
		manifestHash: artifact.hash,
		receipts: report.partCount,
		metrics: staged.metrics
	};
	await save('Staged sparse checkpoint receipts with one mixed failure');
	await finishPartial(meter, bindings, staged.value, report);
	await save('Verified bounded partial summary and retained publication boundary');
	const retry = await meter.measure(() =>
		retryFailedPart(bindings, staged.value, report.partCount)
	);
	const { replacement: lease, finalHashes, backoffMs, partIndex } = retry.value;
	report.replacementLease = {
		attempts: lease.run.attempts,
		unfinishedFeatureParts: 0,
		requestedParts: [partIndex],
		replacedParts: [partIndex],
		retainedReceipts: report.partCount - 1,
		backoffMs,
		metrics: retry.metrics
	};
	await save('Replaced only the failed part for the same manifest');
	report.finalizationWaves = [];
	const request = { finalization: 'incremental', manifestHash: artifact.hash };
	const progress = { rank_inputs: 0, ranked_shards: 0 };
	const wavesPerPhase = Math.ceil(report.partCount / watchlistRankWaveSize);
	for (let wave = 0; wave < wavesPerPhase * 2; wave++) {
		assert.ok(await workspace.batch.heartbeat(run.runKey, lease.leaseToken));
		const { value, metrics } = await meter.measure(() =>
			workspace.complete(run.runKey, lease.leaseToken, { ...request, leaseToken: lease.leaseToken })
		);
		assert.equal(value.state, 'finalizing');
		assert.equal(value.manifestHash, artifact.hash);
		assert.equal(value.partCount, report.partCount);
		const phase = wave < wavesPerPhase ? 'rank_inputs' : 'ranked_shards';
		assert.equal(value.phase, phase);
		const increment = value.completedParts - progress[phase];
		assert.ok(increment > 0 && increment <= watchlistRankWaveSize);
		assert.ok(metrics.r2.calls.get <= watchlistRankWaveSize + 1);
		assert.ok(metrics.r2.calls.put <= watchlistRankWaveSize);
		progress[phase] = value.completedParts;
		report.finalizationWaves.push({
			phase,
			increment,
			completedParts: value.completedParts,
			metrics
		});
	}
	assert.deepEqual(progress, { rank_inputs: report.partCount, ranked_shards: report.partCount });
	await assertUnpublished(bindings, run.runKey);
	const checked = await meter.measure(() =>
		audit(bindings, fixture, { ...staged.value, receiptHashes: finalHashes })
	);
	const { merged, rankValues, rankedShards, relativeSignals, momentumSignals } = checked.value;
	report.rankedParity = {
		result: 'exact',
		rankValues,
		rankedShards,
		rankings: merged.rankings.length,
		events: merged.events.length,
		relativeSignals,
		momentumSignals,
		analysisSha256: digest(JSON.stringify(merged)),
		metrics: checked.metrics
	};
	assert.ok(await workspace.batch.heartbeat(run.runKey, lease.leaseToken));
	const finished = await meter.measure(() =>
		workspace.complete(run.runKey, lease.leaseToken, { ...request, leaseToken: lease.leaseToken })
	);
	assert.equal(finished.value.status, 'complete');
	assert.equal(finished.value.attempts, 2);
	assert.equal(finished.value.completedCount, report.symbols);
	assert.equal(finished.value.candidateCount, merged.rankings.length);
	assert.equal(finished.metrics.r2.calls.get, 1, 'terminal reads only the input manifest');
	assert.equal(finished.metrics.r2.calls.put, 1, 'terminal writes only the compact descriptor');
	const published = await workspace.batch.getPublished('JP', session);
	assert.equal(published.run.runKey, run.runKey);
	assert.deepEqual(published.result, {
		format: 'watchlist-indexed-v1',
		manifestHash: artifact.hash,
		partCount: report.partCount
	});
	const captured = await meter.db
		.prepare(
			`SELECT signal.event_json, signal.first_run_key, signal.first_published_at
		FROM private_watchlist_run_signals AS link
		JOIN private_watchlist_signals AS signal USING (event_id)
		JOIN private_watchlist_outcome_entries AS outcome
			ON outcome.run_key = link.run_key AND outcome.event_id = link.event_id
				AND outcome.instrument_id = signal.instrument_id
		WHERE link.run_key = ? ORDER BY link.event_id`
		)
		.bind(run.runKey)
		.all();
	assert.deepEqual(
		captured.results.map(({ event_json, first_run_key, first_published_at }) => {
			assert.equal(first_run_key, run.runKey);
			assert.equal(first_published_at, published.publishedAt);
			return JSON.parse(event_json);
		}),
		[...merged.events].sort((a, b) =>
			a.event_id < b.event_id ? -1 : Number(a.event_id > b.event_id)
		)
	);
	report.terminal = {
		invoked: true,
		published: true,
		runStatus: finished.value.status,
		attempt: finished.value.attempts,
		capturedEvents: captured.results.length,
		metrics: finished.metrics
	};
	const index = await meter.measure(() =>
		auditCompactRows(meter.db, run.runKey, fixture, merged.rankings)
	);
	report.compactOrder = { ...index.value, metrics: index.metrics, directoryVisible: true };
	report.stagedScope.nodePeakRssKiB = process.resourceUsage().maxRSS;
}
