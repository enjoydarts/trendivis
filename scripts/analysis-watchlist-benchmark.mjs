import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, appendFile, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearInterval, setInterval } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { getPlatformProxy } from '../apps/web/node_modules/wrangler/wrangler-dist/cli.js';
import { MarketImportStore } from '../apps/web/src/lib/server/market-import-store.ts';
import {
	MarketWatchlistStore,
	marketWatchlistInputLength
} from '../apps/web/src/lib/server/market-watchlist.ts';
import { readArtifact } from '../apps/web/src/lib/server/v03/artifacts.ts';
import { chunkedManifestKey } from '../apps/web/src/lib/server/v03/watchlist-chunk-analysis.ts';
import { WatchlistAnalysisWorkspace } from '../apps/web/src/lib/server/v03/watchlist-workspace.ts';
import { finalizeV03Market, prepareV03MarketChunk } from '../packages/core/src/index.ts';
import {
	benchmarkId,
	calendar,
	cutoff,
	makeFixture,
	observedAt,
	session,
	watchlistBatches
} from './analysis-watchlist-benchmark-fixture.mjs';
import { runStagedBenchmark } from './analysis-watchlist-benchmark-staged.mjs';
import { reconstructWatchlistPublication } from './reconstruct-watchlist-publication.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const assets = join(root, 'apps/web/.svelte-kit/cloudflare');
const bundle = join(assets, '_worker.js');
const wrangler = join(root, 'apps/web/node_modules/wrangler/bin/wrangler.js');
const cli = join(root, 'scripts/analysis-private.mjs');
const workerPath = '/api/v1/private-analysis/worker/';
const image = 'trendivis-analysis-local';
const statePrefix = 'trendivis-watchlist-benchmark-';
const partSize = 5;
const finalizationWaveSize = 4;
const maximumSymbols = 4000;
const resultLimit = 10_000_000;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const elapsed = (start) => Math.round(performance.now() - start);
const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) =>
		['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP', 'LANG'].includes(key)
	)
);
Object.assign(env, { CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_NO_UPDATE_CHECK: '1' });

async function getPort() {
	const socket = createSocket().listen(0, '127.0.0.1');
	await once(socket, 'listening');
	const { port } = socket.address();
	const closed = once(socket, 'close');
	socket.close();
	await closed;
	return port;
}

async function localImage() {
	const context = await exec(
		'docker',
		['context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}'],
		{ env }
	);
	assert.match(
		context.stdout.trim(),
		/^(unix|npipe):\/\//,
		'The selected Docker context must use a local socket'
	);
	const inspected = await exec(
		'docker',
		['image', 'inspect', '--format', '{{.Id}} {{.Architecture}} {{.Os}}', image],
		{ env }
	);
	const [id, architecture, os] = inspected.stdout.trim().split(/\s+/);
	assert.match(id, /^sha256:[0-9a-f]{64}$/);
	return { tag: image, id, architecture, os, runFlags: ['--pull=never', '--network', 'none'] };
}

function localConfig(state) {
	return [
		'--config',
		join(state, 'wrangler.json'),
		'--local',
		'--persist-to',
		join(state, 'persist')
	];
}

async function stores(state, operation, preparationLimit) {
	const proxy = await getPlatformProxy({
		configPath: join(state, 'wrangler.json'),
		envFiles: [],
		remoteBindings: false,
		persist: { path: join(state, 'persist', 'v3') }
	});
	try {
		const { DB, HISTORY } = proxy.env;
		return await operation(
			new WatchlistAnalysisWorkspace(DB, HISTORY, { maxInstruments: preparationLimit }),
			DB,
			HISTORY
		);
	} finally {
		await proxy.dispose();
	}
}

async function addWatchlistSymbols(db, symbols) {
	const watchlist = new MarketWatchlistStore(db);
	for (const batch of watchlistBatches(symbols, marketWatchlistInputLength)) {
		assert.equal(await watchlist.add('jquants', batch.join(' ')), batch.length);
	}
}

async function prepare(workspace, expected, report) {
	const started = performance.now();
	let prep = await workspace.preparation.createProgress(session, cutoff);
	assert.equal(prep.requested, expected);
	let steps = 0;
	while (prep.status === 'preparing' && steps <= expected) {
		prep = await workspace.preparation.advanceProgress(prep.id);
		steps++;
		assert.ok(prep && !prep.active);
	}
	assert.equal(steps, expected + 1);
	assert.equal(prep.status, 'ready');
	assert.equal(prep.ready, expected);
	assert.equal(prep.excluded, 0);
	report.elapsedMs[`prepare${expected}`] = elapsed(started);
	const queued = performance.now();
	const run = await workspace.queue(prep.id);
	report.elapsedMs[`queue${expected}`] = elapsed(queued);
	assert.equal(run.eligibleCount, expected);
	assert.equal(run.status, 'queued');
	assert.equal(Date.parse(run.inputCutoffAt), Date.parse(observedAt));
	return run;
}

async function startWorker(state, port, key, operation) {
	const start = performance.now();
	const worker = spawn(
		process.execPath,
		[wrangler, 'dev', ...localConfig(state), '--ip', '127.0.0.1', '--port', String(port)],
		{
			cwd: state,
			env,
			stdio: ['ignore', 'pipe', 'pipe']
		}
	);
	let logs = '';
	worker.stdout.on('data', (chunk) => {
		logs += chunk;
	});
	worker.stderr.on('data', (chunk) => {
		logs += chunk;
	});
	const closed = once(worker, 'close');
	const origin = `http://localhost:${port}`;
	try {
		for (;;) {
			assert.equal(worker.exitCode, null, 'Local Worker exited before listening');
			const ready = await globalThis
				.fetch(origin, {
					redirect: 'manual',
					signal: globalThis.AbortSignal.timeout(1500)
				})
				.catch(() => null);
			if (ready && [200, 303, 403].includes(ready.status)) break;
			assert.ok(elapsed(start) < 35_000, 'Local Worker did not bind');
			await sleep(200);
		}
		return await operation(origin, worker.pid, elapsed(start));
	} finally {
		worker.kill('SIGTERM');
		await closed;
		await appendFile(join(state, 'worker.log'), logs.replaceAll(key, '[synthetic key]'));
	}
}

async function rssTree(rootPid) {
	const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss='], { env });
	const sizes = new Map();
	const children = new Map();
	for (const line of stdout.trim().split('\n')) {
		const [pid, parent, kib] = line.trim().split(/\s+/).map(Number);
		sizes.set(pid, kib);
		children.set(parent, [...(children.get(parent) ?? []), pid]);
	}
	function sum(pid) {
		return (
			(sizes.get(pid) ?? 0) +
			(children.get(pid) ?? []).reduce((total, child) => total + sum(child), 0)
		);
	}
	return sum(rootPid);
}

async function readBody(request) {
	const buffers = [];
	let total = 0;
	for await (const chunk of request) {
		total += chunk.byteLength;
		assert.ok(total <= resultLimit, 'CLI request exceeded the input bound');
		buffers.push(chunk);
	}
	return Buffer.concat(buffers);
}

function recordInput(outgoing, run, step, report) {
	const data = JSON.parse(outgoing);
	assert.equal(data.manifestHash, run.inputManifestHash);
	if (step === 'baseline') {
		assert.equal(data.input.instruments.length, partSize);
		return { stocks: partSize, responseBytes: outgoing.length };
	}
	assert.equal(data.protocol, 2);
	assert.equal(data.partCount, report.partCount);
	if (!data.part) return { index: null };
	const { index, input } = data.part;
	assert.ok(input.instruments.length > 0 && input.instruments.length <= partSize);
	assert.ok(input.instruments.every(({ bars }) => bars.length === calendar.length));
	assert.equal(input.benchmark_bars.length, calendar.length);
	assert.ok(input.benchmark_bars.every(({ instrument_id }) => instrument_id === benchmarkId));
	const digest = sha256(JSON.stringify(input));
	if (step === 'retry') {
		assert.equal(digest, report.initial.inputs.find((row) => row.index === index).sha256);
	}
	return {
		index,
		stocks: input.instruments.map(({ id }) => id),
		responseBytes: outgoing.length,
		sha256: digest
	};
}

async function exercise({ state, port, key, run, step, report }) {
	return startWorker(state, port, key, async (origin, pid, workerStartMs) => {
		const expectedStatus = step === 'initial' ? 'partial' : 'complete';
		const result = {
			inputs: [],
			outputs: [],
			finalizationWaves: [],
			workerStartMs,
			peakLocalWorkerRssKiB: 0
		};
		report[step] = result;
		const confirmedParts = new Set();
		let proxyError;
		const proxy = createServer(async (request, response) => {
			try {
				assert.equal(request.method, 'POST');
				assert.ok(request.url.startsWith(`${workerPath}${run.runKey}/`));
				assert.ok(
					request.headers.authorization === `Bearer ${key}`,
					'Expected benchmark machine credential'
				);
				const action = request.url.split('/').at(-1);
				const target = new URL(request.url, origin);
				const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
				let body = await readBody(request);
				let partIndex;
				if (action === 'finish' && step !== 'baseline') {
					const finish = JSON.parse(body);
					assert.equal(finish.manifestHash, run.inputManifestHash);
					assert.equal(finish.finalization, 'incremental');
					assert.equal(finish.partialSummary, true);
				}
				if (action === 'part') {
					const part = JSON.parse(body);
					partIndex = part.partIndex;
					const input = result.inputs.find(({ index }) => index === part.partIndex);
					assert.equal(part.manifestHash, run.inputManifestHash);
					assert.deepEqual(Object.keys(part.failures), []);
					assert.deepEqual(Object.keys(part.snapshots).sort(), [...input.stocks].sort());
					const rows = part.partitions.reduce((sum, partition) => sum + partition.rows, 0);
					assert.equal(rows, input.stocks.length * calendar.length);
					if (step === 'initial' && !result.wrongManifest) {
						const { manifestHash } = part;
						const otherHash = (manifestHash[0] === '0' ? '1' : '0') + manifestHash.slice(1);
						const invalid = await globalThis.fetch(target, {
							method: 'POST',
							headers,
							body: JSON.stringify({ ...part, manifestHash: otherHash })
						});
						const { error } = await invalid.json();
						result.wrongManifest = { status: invalid.status, code: error.code };
						assert.deepEqual(result.wrongManifest, { status: 422, code: 'invalid_manifest' });
					}
					const failed = step === 'initial' && part.partIndex === report.failedIndex;
					const computedBytes = body.length;
					if (failed) {
						body = Buffer.from(
							JSON.stringify({
								...part,
								snapshots: {},
								partitions: [],
								failures: Object.fromEntries(
									input.stocks.map((id) => [id, 'feature_input_invalid'])
								)
							})
						);
					}
					result.outputs.push({
						index: part.partIndex,
						failed,
						computedBytes,
						sentBytes: body.length,
						rows
					});
				}
				const forwardedAt = performance.now();
				const outgoing = await globalThis.fetch(target, {
					method: 'POST',
					headers,
					body,
					signal: globalThis.AbortSignal.timeout(100_000)
				});
				const bytes = Buffer.from(await outgoing.arrayBuffer());
				if (step === 'initial' && action === 'part' && outgoing.ok) {
					const previousCount = confirmedParts.size;
					confirmedParts.add(partIndex);
					if (confirmedParts.size > previousCount && confirmedParts.size % 50 === 0) {
						console.log(`Recorded ${confirmedParts.size}/${report.partCount} initial parts`);
					}
				}
				if (!outgoing.ok)
					result.lastHttpError = {
						action,
						status: outgoing.status,
						body: bytes.toString().replaceAll(key, '[synthetic key]')
					};
				if (action === 'input' && outgoing.ok) {
					assert.equal(bytes.includes(key), false);
					result.inputs.push(recordInput(bytes, run, step, report));
				}
				if (action === 'finish' && outgoing.ok) {
					assert.equal(bytes.includes(key), false);
					assert.equal(result.finish, undefined);
					const data = JSON.parse(bytes);
					if (outgoing.status === 202) {
						const { phase, completedParts } = data;
						assert.equal(data.state, 'finalizing');
						assert.equal(data.manifestHash, run.inputManifestHash);
						assert.equal(data.partCount, report.partCount);
						if (step === 'initial') assert.equal(phase, 'partial_summary');
						else {
							assert.equal(step, 'retry');
							assert.ok(phase === 'rank_inputs' || phase === 'ranked_shards');
						}
						assert.ok(
							Number.isSafeInteger(completedParts) &&
								completedParts > 0 &&
								completedParts <= report.partCount
						);
						const previous = result.finalizationWaves.at(-1);
						if (previous?.phase === 'ranked_shards') assert.equal(phase, 'ranked_shards');
						// Incoming parts can already have durable partial summaries before the first finish.
						const increment =
							phase === 'partial_summary' && !previous
								? null
								: completedParts - (previous?.phase === phase ? previous.completedParts : 0);
						if (increment !== null) assert.ok(increment > 0 && increment <= finalizationWaveSize);
						result.finalizationWaves.push({
							phase,
							completedParts,
							increment,
							elapsedMs: elapsed(forwardedAt)
						});
					} else {
						assert.equal(outgoing.status, 200);
						assert.equal(data.runKey, run.runKey);
						assert.equal(data.status, expectedStatus);
						assert.equal(data.attempts, step === 'retry' ? 2 : 1);
						result.finish = {
							run: data.runKey,
							status: data.status,
							complete: data.completedCount,
							failed: data.failedCount,
							attempts: data.attempts,
							elapsedMs: elapsed(forwardedAt)
						};
					}
				}
				response.writeHead(outgoing.status, { 'content-type': 'application/json' }).end(bytes);
			} catch (error) {
				proxyError ??= error;
				response.writeHead(502).end();
			}
		}).listen(0, '127.0.0.1');
		await once(proxy, 'listening');
		let sampling = false;
		const timer = setInterval(async () => {
			if (sampling) return;
			sampling = true;
			try {
				result.peakLocalWorkerRssKiB = Math.max(result.peakLocalWorkerRssKiB, await rssTree(pid));
			} catch {
				/* This optional metric is unavailable on some hosts. */
			} finally {
				sampling = false;
			}
		}, 500);
		const started = performance.now();
		try {
			const origin = `http://localhost:${proxy.address().port}`;
			const argv = [cli, '--run', run.runKey, '--url', origin, '--image', report.docker.id];
			const done = await exec(process.execPath, argv, {
				cwd: root,
				env: { ...env, ANALYSIS_WORKER_KEY: key },
				timeout: Math.max(600_000, report.partCount * 3_000)
			}).catch(({ code, stdout, stderr }) => ({ code, stdout, stderr }));
			if (proxyError) throw proxyError;
			result.cli = {
				code: done.code ?? 0,
				stdout: done.stdout?.trim(),
				stderr: done.stderr?.trim()
			};
			assert.equal(result.cli.code, step === 'initial' ? 1 : 0, JSON.stringify(result.cli));
			assert.equal(result.finish?.status, expectedStatus);
			return result;
		} finally {
			clearInterval(timer);
			report.elapsedMs[step] = elapsed(started);
			await new Promise((settle) => proxy.close(settle));
		}
	});
}

async function receipts(db, run) {
	return (
		await db
			.prepare(
				`SELECT part_index AS partIndex, attempt, failed, artifact_sha256 AS artifactHash
		FROM watchlist_chunk_results WHERE run_key = ? ORDER BY part_index, attempt`
			)
			.bind(run)
			.all()
	).results;
}

async function audit(state, report) {
	const start = performance.now();
	await stores(state, async (workspace, db, bucket) => {
		const publication = await workspace.batch.getPublished('JP', session);
		assert.ok(publication && !publication.stale);
		const { run, result } = publication;
		assert.equal(run.runKey, report.retry.finish.run);
		assert.equal(run.inputManifestHash, report.manifestHash);
		assert.equal(run.completedCount, report.symbols);
		assert.equal(run.failedCount, 0);
		assert.equal(run.attempts, 2);
		const allReceipts = await receipts(db, run.runKey);
		assert.equal(allReceipts.length, report.partCount + 1);
		assert.deepEqual(
			allReceipts.filter(({ attempt }) => attempt === 1),
			report.initialReceipts
		);
		assert.deepEqual(
			allReceipts
				.filter(({ attempt }) => attempt === 2)
				.map(({ partIndex, failed }) => ({ partIndex, failed })),
			[{ partIndex: report.failedIndex, failed: 0 }]
		);
		const manifestKey = chunkedManifestKey(run);
		const manifest = await readArtifact(bucket, manifestKey);
		assert.equal(manifest.version, 2);
		assert.ok(!Object.hasOwn(manifest, 'wire'));
		assert.equal(manifest.benchmark.instrument.id, benchmarkId);
		assert.equal(manifest.parts.length, report.partCount);
		assert.equal(manifest.requestedInstrumentIds.length, report.symbols);
		assert.deepEqual(
			manifest.parts.flat().map(({ instrumentId }) => instrumentId),
			run.eligibleInstrumentIds
		);
		report.manifest = {
			compressedBytes: (await bucket.head(manifestKey)).size,
			partCount: manifest.parts.length
		};
		const { analysis, historyParts, partitions } = await reconstructWatchlistPublication(
			db,
			bucket,
			run,
			result,
			manifest
		);
		assert.equal(analysis.instruments.length, report.symbols);
		assert.equal(historyParts.length, report.partCount);
		let historyBytes = 0;
		const chunks = [];
		const oracleStarted = performance.now();
		const context = {
			market: 'JP',
			session,
			asOf: manifest.asOf,
			config: manifest.strategy,
			sessions: calendar.map(({ date }) => date)
		};
		for (const { partIndex, historyKey } of historyParts) {
			const history = await readArtifact(bucket, historyKey);
			historyBytes += (await bucket.head(historyKey)).size;
			const instruments = [];
			for (const ref of manifest.parts[partIndex]) {
				const { wire } = await workspace.preparation.readInputRef(ref);
				const [{ id, bars }] = wire.instruments;
				const snapshots = history[id];
				assert.equal(snapshots.length, calendar.length);
				instruments.push({ instrument_id: id, bars, snapshots });
			}
			chunks.push(prepareV03MarketChunk({ ...context, instruments }));
		}
		assert.deepEqual(analysis, finalizeV03Market(chunks));
		report.elapsedMs.globalOracleParity = elapsed(oracleStarted);
		let parquetBytes = 0;
		let parquetRows = 0;
		for (const part of partitions) {
			const object = await bucket.get(part.key);
			assert.equal(object?.httpMetadata?.contentType, 'application/vnd.apache.parquet');
			const bytes = Buffer.from(await object.arrayBuffer());
			assert.equal(bytes.subarray(0, 4).toString(), 'PAR1');
			assert.equal(bytes.subarray(-4).toString(), 'PAR1');
			assert.equal(sha256(bytes), part.sha256);
			parquetRows += part.rows;
			parquetBytes += bytes.length;
		}
		assert.equal(parquetRows, report.symbols * calendar.length);
		const snapshotKey = await db
			.prepare('SELECT snapshot_key FROM analysis_runs WHERE run_key = ?')
			.bind(run.runKey)
			.first('snapshot_key');
		const snapshot = await bucket.head(snapshotKey);
		assert.ok(snapshot);
		if (result.format === 'watchlist-indexed-v1') {
			const { results: links } = await db
				.prepare(
					`SELECT entry.event_id, first_run_key FROM private_watchlist_outcome_entries AS entry
				JOIN private_watchlist_signals AS signal USING (event_id)
				WHERE entry.run_key = ? ORDER BY entry.event_id`
				)
				.bind(run.runKey)
				.all();
			assert.deepEqual(
				links.map(({ event_id }) => event_id),
				analysis.events.map(({ event_id }) => event_id).sort()
			);
			assert.ok(
				links.every(
					({ first_run_key }) =>
						first_run_key === run.runKey || first_run_key === report.retainedRun
				)
			);
		}
		report.final = {
			snapshotFormat: result.format ?? 'legacy',
			snapshotBytes: snapshot.size,
			rankCount: analysis.rankings.length,
			eventCount: analysis.events.length,
			globalOracleParity: 'exact',
			rankingHash: sha256(JSON.stringify(analysis.rankings)),
			historyParts: historyParts.length,
			historyBytes,
			parquetPartitions: partitions.length,
			parquetRows,
			parquetBytes,
			parquetMonths: new Set(partitions.map(({ month }) => month)).size
		};
	});
	report.elapsedMs.audit = elapsed(start);
}

function storageConfig() {
	return {
		name: 'trendivis-watchlist-benchmark',
		compatibility_date: '2026-11-01',
		send_metrics: false,
		d1_databases: [
			{
				binding: 'DB',
				database_name: 'trendivis-watchlist-benchmark',
				database_id: '00000000-0000-4000-8000-000000000001',
				migrations_dir: join(root, 'migrations'),
				remote: false
			}
		],
		r2_buckets: [
			{ binding: 'HISTORY', bucket_name: 'trendivis-watchlist-benchmark', remote: false }
		]
	};
}

async function migrate(state) {
	await exec(
		process.execPath,
		[wrangler, 'd1', 'migrations', 'apply', 'DB', ...localConfig(state)],
		{ cwd: state, env, timeout: 90_000 }
	);
}

async function benchmark(state, count, report, save) {
	const key = randomBytes(32).toString('base64url');
	const port = await getPort();
	await access(bundle).catch(() => {
		throw new Error('Build the web Worker first with pnpm --filter @trendivis/web build');
	});
	report.docker = await localImage();
	const config = {
		...storageConfig(),
		main: bundle,
		assets: { binding: 'ASSETS', directory: assets },
		vars: { AUTH_ORIGIN: `http://localhost:${port}`, ANALYSIS_WORKER_KEY: key }
	};
	const configFile = join(state, 'wrangler.json');
	await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
	try {
		await migrate(state);
		const { symbols, imports } = makeFixture(count);
		const baseline = await stores(state, async (workspace, db, bucket) => {
			const seed = performance.now();
			const store = new MarketImportStore(db, bucket);
			for (const item of imports) {
				const job = await store.save(item, { id: `benchmark-v1:${item.instrument.id}` });
				assert.equal(job.stored, calendar.length);
				assert.equal(job.requests, 0);
			}
			report.ingest = await db
				.prepare(
					`SELECT count(*) AS instruments, sum(request_count) AS providerRequests,
				(SELECT count(*) FROM market_bar_observations) AS priceObservations FROM market_import_jobs`
				)
				.first();
			assert.deepEqual(report.ingest, {
				instruments: count + 1,
				providerRequests: 0,
				priceObservations: (count + 1) * calendar.length
			});
			report.elapsedMs.seed = elapsed(seed);
			await addWatchlistSymbols(db, symbols.slice(0, partSize));
			return prepare(workspace, partSize, report);
		});
		await save('Seeded fabricated prices and prepared the baseline');
		await exercise({ state, port, key, run: baseline, step: 'baseline', report });
		const run = await stores(
			state,
			async (workspace, db) => {
				const previous = await workspace.batch.getPublished('JP', session);
				assert.equal(previous.run.runKey, baseline.runKey);
				assert.ok(previous.result.analysis.rankings.length > 0);
				report.baselineRankingHash = sha256(JSON.stringify(previous.result.analysis.rankings));
				report.baselineSnapshotHash = sha256(JSON.stringify(previous.result));
				await addWatchlistSymbols(db, symbols.slice(partSize));
				return prepare(workspace, count, report);
			},
			count
		);
		report.manifestHash = run.inputManifestHash;
		await save('Published baseline and prepared full watchlist');
		const initial = await exercise({ state, port, key, run, step: 'initial', report });
		assert.deepEqual(
			initial.inputs.map(({ index }) => index),
			[...Array.from({ length: report.partCount }, (_, index) => index), null]
		);
		assert.deepEqual(
			initial.outputs.filter(({ failed }) => failed).map(({ index }) => index),
			[report.failedIndex]
		);
		const failedStocks = initial.inputs.find(({ index }) => index === report.failedIndex).stocks;
		assert.equal(initial.finish.complete, count - failedStocks.length);
		assert.equal(initial.finish.failed, failedStocks.length);
		if (initial.finalizationWaves.length) {
			assert.equal(initial.finalizationWaves.at(-1).completedParts, report.partCount);
		}
		const retryAt = await stores(state, async (workspace, db) => {
			const previous = await workspace.batch.getPublished('JP', session);
			assert.equal(previous.run.runKey, baseline.runKey);
			assert.equal(sha256(JSON.stringify(previous.result)), report.baselineSnapshotHash);
			report.retainedRun = previous.run.runKey;
			const partial = await workspace.batch.getResult(run.runKey);
			assert.equal(partial.run.status, 'partial');
			assert.equal(partial.run.publishedAt, null);
			assert.deepEqual(
				partial.run.failures,
				Object.fromEntries(failedStocks.map((id) => [id, 'feature_input_invalid']))
			);
			assert.deepEqual(partial.result, {
				format: 'watchlist-partial-v1',
				manifestHash: run.inputManifestHash,
				partCount: report.partCount,
				attempt: 1
			});
			initial.partial = { descriptor: partial.result, failures: partial.run.failures };
			report.initialReceipts = await receipts(db, run.runKey);
			assert.equal(report.initialReceipts.length, report.partCount);
			assert.deepEqual(
				report.initialReceipts.filter(({ failed }) => failed).map(({ partIndex }) => partIndex),
				[report.failedIndex]
			);
			const retry = await workspace.batch.retry(run.runKey);
			assert.equal(retry.status, 'queued');
			assert.ok(retry.retryAfterAt);
			return Date.parse(retry.retryAfterAt);
		});
		await save('Confirmed the partial run retained the prior ranking');
		await sleep(Math.max(0, retryAt - Date.now()) + 100);
		const retry = await exercise({ state, port, key, run, step: 'retry', report });
		assert.deepEqual(
			retry.inputs.map(({ index }) => index),
			[report.failedIndex, null]
		);
		assert.deepEqual(
			retry.outputs.map(({ index }) => index),
			[report.failedIndex]
		);
		assert.deepEqual(
			retry.finalizationWaves.map(({ phase, completedParts }) => [phase, completedParts]),
			Array.from({ length: Math.ceil(report.partCount / finalizationWaveSize) }, (_, index) => [
				'ranked_shards',
				Math.min((index + 1) * finalizationWaveSize, report.partCount)
			])
		);
		assert.equal(retry.finish.complete, count);
		await save('Retry recalculated only the failed part');
		await audit(state, report);
	} finally {
		delete config.vars.ANALYSIS_WORKER_KEY;
		await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
	}
}

async function main() {
	const { values } = parseArgs({
		options: {
			symbols: { type: 'string' },
			audit: { type: 'string' },
			'staged-results': { type: 'boolean' },
			help: { type: 'boolean' }
		}
	});
	if (values.help) {
		console.log(
			`node scripts/analysis-watchlist-benchmark.mjs [--symbols 6–4000]\nnode scripts/analysis-watchlist-benchmark.mjs --audit <local report.json>\nnode scripts/analysis-watchlist-benchmark.mjs --staged-results [--symbols 6–4000]\nThe default benchmark uses a built web Worker and the existing trendivis-analysis-local image.\nStaged mode publishes sparse local receipts without price ingest or Docker.`
		);
		return;
	}
	const temp = await realpath(tmpdir());
	if (values.audit) {
		assert.ok(!values.symbols && !values['staged-results'], 'Use --audit by itself');
		const path = await realpath(resolve(values.audit));
		assert.equal(basename(path), 'report.json');
		const state = dirname(path);
		assert.equal(dirname(state), temp);
		assert.ok(basename(state).startsWith(statePrefix));
		const report = JSON.parse(await readFile(path, 'utf8'));
		assert.notEqual(
			report.mode,
			'staged-results',
			'Staged checkpoint parity is audited during the run'
		);
		await audit(state, report);
		delete report.error;
		await writeFile(path, JSON.stringify(report, null, 2) + '\n');
		console.log(`Audited existing computation at ${path}`);
		return;
	}
	const staged = values['staged-results'] === true;
	const count = Number(values.symbols ?? (staged ? '1000' : '100'));
	assert.ok(
		Number.isInteger(count) && count >= 6 && count <= maximumSymbols,
		`Choose a whole number from 6 to ${maximumSymbols}`
	);
	const state = await mkdtemp(join(temp, statePrefix));
	const path = join(state, 'report.json');
	const started = performance.now();
	const partCount = Math.ceil(count / partSize);
	const report = {
		...(staged ? { mode: 'staged-results' } : {}),
		symbols: count,
		session,
		cutoff,
		observedAt,
		sessions: calendar.length,
		partSize,
		partCount,
		failedIndex: Math.min(7, partCount - 1),
		elapsedMs: {}
	};
	console.log(`Local benchmark report ${path}`);
	async function save(message) {
		report.elapsedMs.total = elapsed(started);
		await writeFile(path, JSON.stringify(report, null, 2) + '\n');
		console.log(`${message} (${report.elapsedMs.total} ms)`);
	}
	try {
		if (staged) {
			await writeFile(join(state, 'wrangler.json'), JSON.stringify(storageConfig()));
			await migrate(state);
			await stores(state, (_workspace, db, bucket) => runStagedBenchmark(db, bucket, report, save));
			await save('Verified the compact publication and exact sparse-fixture parity');
		} else {
			await benchmark(state, count, report, save);
			await save('Verified published ranking, exact global oracle parity, and Parquet integrity');
		}
	} catch (error) {
		report.error = error.message;
		await save('Benchmark stopped');
		throw error;
	}
}

await main();
