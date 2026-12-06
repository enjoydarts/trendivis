import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { env, execPath } from 'node:process';
import { test } from 'node:test';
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
