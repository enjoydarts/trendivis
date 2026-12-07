import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { env, execPath } from 'node:process';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runId = 'a'.repeat(64);
const workerKey = 'local-fake-worker-key-for-runner-tests';
const manifestHash = 'b'.repeat(64);
const leaseToken = 'local-lease-token';
const runner = fileURLToPath(new URL('../../scripts/analysis-private.mjs', import.meta.url));
const workerPath = '/api/v1/private-analysis/worker/';

for (const [mode, args] of [
	['explicit run', ['--run', runId]],
	['next watchlist run', ['--next-watchlist']]
] as const) {
	test(`${mode} submits offline output and retries a lost completion response`, async (t) => {
		const directory = await mkdtemp(join(tmpdir(), 'trendivis-runner-'));
		t.after(() => rm(directory, { recursive: true, force: true }));
		await writeFile(
			join(directory, 'docker'),
			`#!/usr/bin/env node
if (process.env.ANALYSIS_WORKER_KEY || process.argv.slice(2).join(' ') !== 'run --rm --pull=never --network none -i trendivis-analysis-local python -m engine.batch_runner') process.exit(1)
let data = ''
for await (const chunk of process.stdin) data += chunk
if (JSON.parse(data).calendar.length !== 0) process.exit(1)
process.stdout.write(JSON.stringify({snapshots:{}, partitions:[], failures:{}}))
`,
			{ mode: 0o700 }
		);
		const calls: { action: string; authorization?: string; body: unknown }[] = [];
		const server = createServer(async (request, response) => {
			const action =
				request.url === `${workerPath}claim-next`
					? 'claim-next'
					: (request.url?.slice(`${workerPath}${runId}/`.length) ?? '');
			let json = '';
			for await (const chunk of request) json += chunk;
			calls.push({ action, authorization: request.headers.authorization, body: JSON.parse(json) });
			if (action === 'finish' && calls.filter((call) => call.action === 'finish').length === 1) {
				request.socket.destroy();
				return;
			}
			response.setHeader('content-type', 'application/json');
			const fixtures: Record<string, unknown> = {
				claim: { leaseToken },
				'claim-next': { leaseToken, run: { runKey: runId } },
				input: { manifestHash, input: { calendar: [] } },
				heartbeat: { leaseExpiresAt: '2026-12-07T10:30:00.000Z' },
				finish: {
					market: 'JP',
					sessionDate: '2026-12-07',
					status: 'complete',
					completedCount: 1,
					eligibleCount: 1
				}
			};
			response.end(JSON.stringify(fixtures[action] ?? {}));
		});
		await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
		t.after(() => {
			server.closeAllConnections();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		});
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		const { stdout, stderr } = await promisify(execFile)(
			execPath,
			[runner, ...args, '--url', `http://localhost:${address.port}`],
			{
				env: {
					...env,
					PATH: `${directory}${delimiter}${env.PATH}`,
					ANALYSIS_WORKER_KEY: workerKey
				},
				timeout: 10_000
			}
		);
		assert.match(stdout, /JP 2026-12-07 complete .*1\/1 processed/);
		assert.equal(stderr, '');
		assert.deepEqual(
			calls.map(({ action }) => action),
			[mode === 'explicit run' ? 'claim' : 'claim-next', 'input', 'heartbeat', 'finish', 'finish']
		);
		assert.ok(calls.every(({ authorization }) => authorization === `Bearer ${workerKey}`));
		assert.deepEqual(calls[3].body, {
			manifestHash,
			leaseToken,
			snapshots: {},
			partitions: [],
			failures: {}
		});
		assert.deepEqual(calls[4].body, calls[3].body);
	});
}

test('an idle watchlist poll succeeds without starting Docker or making another request', async (t) => {
	const calls: string[] = [];
	const server = createServer((request, response) => {
		calls.push(`${request.method} ${request.url}`);
		response.writeHead(204).end();
	});
	await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	const { stdout, stderr } = await promisify(execFile)(
		execPath,
		[runner, '--next-watchlist', '--url', `http://localhost:${address.port}`],
		{ env: { ...env, PATH: '', ANALYSIS_WORKER_KEY: workerKey }, timeout: 10_000 }
	);
	assert.match(stdout, /No private watchlist runs are ready/);
	assert.equal(stderr, '');
	assert.deepEqual(calls, [`POST ${workerPath}claim-next`]);
});

interface RunnerCall {
	action: string;
	authorization?: string;
	body: Record<string, unknown>;
}

async function chunkRunner(
	t: TestContext,
	respond: (call: RunnerCall) => unknown,
	args = ['--next-watchlist']
) {
	const directory = await mkdtemp(join(tmpdir(), 'trendivis-chunk-runner-'));
	const calculations = join(directory, 'calculations');
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(calculations, '');
	await writeFile(
		join(directory, 'docker'),
		`#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
if (process.env.ANALYSIS_WORKER_KEY || process.argv.slice(2).join(' ') !== 'run --rm --pull=never --network none -i trendivis-analysis-local python -m engine.batch_runner') process.exit(1)
let data = ''
for await (const chunk of process.stdin) data += chunk
const { marker } = JSON.parse(data)
appendFileSync(process.env.TRENDIVIS_TEST_CALCULATIONS, marker + '\\n')
const snapshots = { [marker]: marker === 'large-result' ? [{ blob: 'x'.repeat(9_999_900) }] : [] }
process.stdout.write(JSON.stringify({ snapshots, partitions: [], failures: {} }))
`,
		{ mode: 0o700 }
	);
	const calls: RunnerCall[] = [];
	const server = createServer(async (request, response) => {
		const action =
			request.url === `${workerPath}claim-next`
				? 'claim-next'
				: (request.url?.slice(`${workerPath}${runId}/`.length) ?? '');
		let json = '';
		for await (const chunk of request) json += chunk;
		const call = { action, authorization: request.headers.authorization, body: JSON.parse(json) };
		calls.push(call);
		const result = respond(call);
		if (result === 'drop-response') {
			request.socket.destroy();
			return;
		}
		if (result instanceof Response) {
			response.writeHead(result.status, Object.fromEntries(result.headers));
			response.end(await result.text());
			return;
		}
		response.setHeader('content-type', 'application/json');
		response.end(JSON.stringify(result));
	});
	await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	return {
		calls,
		calculations: async () => (await readFile(calculations, 'utf8')).split('\n').filter(Boolean),
		execute: () =>
			promisify(execFile)(
				execPath,
				[runner, ...args, '--url', `http://localhost:${address.port}`],
				{
					env: {
						...env,
						PATH: `${directory}${delimiter}${env.PATH}`,
						ANALYSIS_WORKER_KEY: workerKey,
						TRENDIVIS_TEST_CALCULATIONS: calculations
					},
					timeout: 10_000
				}
			)
	};
}

const completeRun = {
	market: 'JP',
	sessionDate: '2026-12-07',
	status: 'complete',
	completedCount: 4,
	eligibleCount: 4
};

function finalizing(
	phase: 'rank_inputs' | 'ranked_shards' | 'partial_summary',
	completedParts: number,
	overrides: Record<string, unknown> = {}
) {
	return Response.json(
		{ state: 'finalizing', phase, manifestHash, partCount: 4, completedParts, ...overrides },
		{ status: 202 }
	);
}

test('a replacement lease resumes at the second part and retries only the lost submissions', async (t) => {
	const committed = new Set([0, 2]);
	let droppedPart = false;
	let published = false;
	const fixture = await chunkRunner(t, ({ action, body }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') {
			const index = [0, 1, 2, 3].find((part) => !committed.has(part));
			return {
				protocol: 2,
				manifestHash,
				partCount: 4,
				part: index === undefined ? null : { index, input: { marker: `part-${index}` } }
			};
		}
		if (action === 'part' && typeof body.partIndex === 'number') {
			committed.add(body.partIndex);
			if (!droppedPart) {
				droppedPart = true;
				return 'drop-response';
			}
			return { partIndex: body.partIndex };
		}
		if (action === 'finish') {
			if (!published) {
				published = true;
				return 'drop-response';
			}
			return completeRun;
		}
		return {};
	});

	const { stdout, stderr } = await fixture.execute();
	assert.match(stdout, /JP 2026-12-07 complete .*4\/4 processed/);
	assert.equal(stderr, '');
	assert.deepEqual(await fixture.calculations(), ['part-1', 'part-3']);
	assert.deepEqual([...committed], [0, 2, 1, 3]);
	assert.ok(fixture.calls.every(({ authorization }) => authorization === `Bearer ${workerKey}`));
	const parts = fixture.calls.filter(({ action }) => action === 'part').map(({ body }) => body);
	assert.deepEqual(parts, [
		{
			leaseToken,
			manifestHash,
			partIndex: 1,
			snapshots: { 'part-1': [] },
			failures: {},
			partitions: []
		},
		{
			leaseToken,
			manifestHash,
			partIndex: 1,
			snapshots: { 'part-1': [] },
			failures: {},
			partitions: []
		},
		{
			leaseToken,
			manifestHash,
			partIndex: 3,
			snapshots: { 'part-3': [] },
			failures: {},
			partitions: []
		}
	]);
	assert.deepEqual(
		fixture.calls.filter(({ action }) => action === 'finish').map(({ body }) => body),
		[
			{ leaseToken, manifestHash, finalization: 'incremental', partialSummary: true },
			{ leaseToken, manifestHash, finalization: 'incremental', partialSummary: true }
		]
	);
	assert.equal(fixture.calls.filter(({ action }) => action === 'heartbeat').length, 3);
	assert.equal(
		fixture.calls.some(({ action }) => action === 'fail'),
		false
	);
});

test('a replacement explicit lease finalizes completed parts without starting Docker', async (t) => {
	const fixture = await chunkRunner(
		t,
		({ action }) => {
			if (action === 'claim') return { leaseToken };
			if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
			if (action === 'finish') return completeRun;
			return {};
		},
		['--run', runId]
	);
	await fixture.execute();
	assert.deepEqual(await fixture.calculations(), []);
	assert.deepEqual(
		fixture.calls.map(({ action }) => action),
		['claim', 'input', 'heartbeat', 'finish']
	);
	assert.deepEqual(fixture.calls[3].body, {
		leaseToken,
		manifestHash,
		finalization: 'incremental',
		partialSummary: true
	});
});

test('renews each finalization wave and accepts replayed progress without recomputing features', async (t) => {
	let partPending = true;
	const replies = [
		finalizing('rank_inputs', 0),
		'drop-response',
		finalizing('rank_inputs', 0),
		finalizing('rank_inputs', 3),
		finalizing('ranked_shards', 0),
		finalizing('ranked_shards', 4),
		'drop-response',
		completeRun
	];
	const fixture = await chunkRunner(t, ({ action }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') {
			return {
				protocol: 2,
				manifestHash,
				partCount: 4,
				part: partPending ? { index: 3, input: { marker: 'part-3' } } : null
			};
		}
		if (action === 'part') {
			partPending = false;
			return { partIndex: 3 };
		}
		if (action === 'finish') return replies.shift();
		return {};
	});
	const { stdout, stderr } = await fixture.execute();
	assert.match(stdout, /JP 2026-12-07 complete .*4\/4 processed/);
	assert.equal(stderr, '');
	assert.deepEqual(await fixture.calculations(), ['part-3']);
	assert.equal(replies.length, 0);
	assert.deepEqual(
		fixture.calls.map(({ action }) => action),
		[
			'claim-next',
			'input',
			'heartbeat',
			'part',
			'input',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish',
			'finish',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish',
			'finish'
		]
	);
	assert.ok(
		fixture.calls
			.filter(({ action }) => action === 'finish')
			.every(
				({ body }) =>
					body.leaseToken === leaseToken &&
					body.manifestHash === manifestHash &&
					body.finalization === 'incremental' &&
					body.partialSummary === true
			)
	);
});

test('replays completion if a concurrent finish ended the lease after progress', async (t) => {
	let heartbeats = 0;
	let finishes = 0;
	const fixture = await chunkRunner(t, ({ action }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
		if (action === 'heartbeat' && ++heartbeats === 2) return new Response(null, { status: 409 });
		if (action === 'finish') return ++finishes === 1 ? finalizing('ranked_shards', 4) : completeRun;
		return {};
	});
	const { stdout } = await fixture.execute();
	assert.match(stdout, /JP 2026-12-07 complete .*4\/4 processed/);
	assert.deepEqual(await fixture.calculations(), []);
	assert.deepEqual(
		fixture.calls.map(({ action }) => action),
		['claim-next', 'input', 'heartbeat', 'finish', 'heartbeat', 'finish']
	);
	assert.deepEqual(fixture.calls[3].body, fixture.calls[5].body);
});

test('replays partial summary progress with the same lease until a terminal partial response', async (t) => {
	const replies = [
		finalizing('partial_summary', 2),
		'drop-response',
		finalizing('partial_summary', 2),
		finalizing('partial_summary', 4),
		{ ...completeRun, status: 'partial', completedCount: 3 }
	];
	const fixture = await chunkRunner(t, ({ action }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
		if (action === 'finish') return replies.shift();
		return {};
	});
	await assert.rejects(fixture.execute, {
		code: 1,
		stdout: /^JP 2026-12-07 partial .*3\/4 processed\n$/,
		stderr: ''
	});
	assert.equal(replies.length, 0);
	assert.deepEqual(await fixture.calculations(), []);
	assert.deepEqual(
		fixture.calls.map(({ action }) => action),
		[
			'claim-next',
			'input',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish',
			'finish',
			'heartbeat',
			'finish',
			'heartbeat',
			'finish'
		]
	);
	for (const { body } of fixture.calls.filter(({ action }) => action === 'finish')) {
		assert.deepEqual(body, {
			leaseToken,
			manifestHash,
			finalization: 'incremental',
			partialSummary: true
		});
	}
});

test('rejects a complete result after partial summary progress', async (t) => {
	let finishes = 0;
	const fixture = await chunkRunner(t, ({ action }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
		if (action === 'finish')
			return ++finishes === 1 ? finalizing('partial_summary', 4) : completeRun;
		return {};
	});
	await assert.rejects(fixture.execute, /invalid completed run/);
	assert.deepEqual(await fixture.calculations(), []);
	assert.equal(finishes, 2);
});

for (const [name, overrides] of [
	['wrong phase', { phase: 'unrecognized' }],
	['wrong state', { state: 'complete' }],
	['different manifest', { manifestHash: 'c'.repeat(64) }],
	['different part count', { partCount: 5 }],
	['negative progress', { completedParts: -1 }],
	['noninteger progress', { completedParts: 1.5 }],
	['progress beyond the part count', { completedParts: 5 }]
] as const) {
	test(`rejects a finalization response with ${name}`, async (t) => {
		const fixture = await chunkRunner(t, ({ action }) => {
			if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
			if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
			if (action === 'finish') return finalizing('partial_summary', 2, overrides);
			return {};
		});
		await assert.rejects(fixture.execute, /invalid finalization progress/);
		assert.deepEqual(await fixture.calculations(), []);
		assert.deepEqual(
			fixture.calls.map(({ action }) => action),
			['claim-next', 'input', 'heartbeat', 'finish', 'fail']
		);
	});
}

for (const [name, steps, message] of [
	[
		'its count decreases',
		[
			['rank_inputs', 2],
			['rank_inputs', 1]
		],
		/moved backward/
	],
	[
		'its phase moves backward',
		[
			['ranked_shards', 1],
			['rank_inputs', 4]
		],
		/moved backward/
	],
	[
		'partial summary moves to rank finalization',
		[
			['partial_summary', 4],
			['ranked_shards', 1]
		],
		/changed finalization path/
	],
	[
		'rank finalization moves to partial summary',
		[
			['rank_inputs', 4],
			['partial_summary', 1]
		],
		/changed finalization path/
	],
	[
		'repeated progress stalls',
		[
			['ranked_shards', 1],
			['ranked_shards', 1],
			['ranked_shards', 1]
		],
		/stopped advancing/
	]
] as const) {
	test(`stops finalization when ${name}`, async (t) => {
		const progress = [...steps];
		const fixture = await chunkRunner(t, ({ action }) => {
			if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
			if (action === 'input') return { protocol: 2, manifestHash, partCount: 4, part: null };
			if (action === 'finish') {
				const step = progress.shift();
				return step ? finalizing(step[0], step[1]) : completeRun;
			}
			return {};
		});
		await assert.rejects(fixture.execute, message);
		assert.deepEqual(await fixture.calculations(), []);
		assert.equal(progress.length, 0);
		assert.equal(fixture.calls.at(-1)?.action, 'fail');
	});
}

test('checks the whole part submission against the byte limit after computation', async (t) => {
	const fixture = await chunkRunner(t, ({ action }) => {
		if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
		if (action === 'input') {
			return {
				protocol: 2,
				manifestHash,
				partCount: 2,
				part: { index: 1, input: { marker: 'large-result' } }
			};
		}
		return {};
	});
	await assert.rejects(fixture.execute, /result exceeds the submission limit/);
	assert.deepEqual(await fixture.calculations(), ['large-result']);
	assert.deepEqual(
		fixture.calls.map(({ action }) => action),
		['claim-next', 'input', 'heartbeat', 'fail']
	);
});

for (const [change, response, message] of [
	['part index repeats', { part: { index: 1, input: { marker: 'repeated' } } }, /earlier part/],
	['manifest changes', { manifestHash: 'c'.repeat(64), part: null }, /changed the input manifest/],
	['protocol changes', { protocol: 3, part: null }, /changed the chunk protocol/],
	['part count changes', { partCount: 5, part: null }, /changed the chunk protocol/],
	[
		'part index is out of bounds',
		{ part: { index: 4, input: { marker: 'invalid' } } },
		/invalid part/
	]
] as const) {
	test(`stops a chunked run when its ${change}`, async (t) => {
		const initial = {
			protocol: 2,
			manifestHash,
			partCount: 4,
			part: { index: 1, input: { marker: 'part-1' } }
		};
		let inputCount = 0;
		const fixture = await chunkRunner(t, ({ action }) => {
			if (action === 'claim-next') return { leaseToken, run: { runKey: runId } };
			if (action === 'input') return inputCount++ === 0 ? initial : { ...initial, ...response };
			if (action === 'part') return { partIndex: 1 };
			return {};
		});
		await assert.rejects(fixture.execute, message);
		assert.deepEqual(await fixture.calculations(), ['part-1']);
		assert.deepEqual(
			fixture.calls.map(({ action }) => action),
			['claim-next', 'input', 'heartbeat', 'part', 'input', 'fail']
		);
	});
}
