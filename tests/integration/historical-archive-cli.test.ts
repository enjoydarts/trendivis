import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { env, execPath } from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const runner = fileURLToPath(
	new URL('../../scripts/analysis-historical-local.ts', import.meta.url)
);

test('shows usage without contacting Docker', async () => {
	const { stdout, stderr } = await execute(execPath, [runner, '--help'], {
		env: { ...env, PATH: '' }
	});
	assert.match(stdout, /analysis:historical/);
	assert.equal(stderr, '');
});

test('rejects a remote Docker context before opening files or starting analysis', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'trendivis-historical-cli-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const calls = join(directory, 'calls');
	await writeFile(
		join(directory, 'docker'),
		`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
if (process.env.ANALYSIS_WORKER_KEY) process.exit(1);
const args = process.argv.slice(2);
appendFileSync(process.env.TRENDIVIS_TEST_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'context' && args[1] === 'inspect') process.stdout.write('ssh://user@remote.invalid\\n');
else process.exit(1);
`,
		{ mode: 0o700 }
	);
	const files = ['a', 'b'].map((letter) => `jp-replay-${letter.repeat(64)}.json`);
	await assert.rejects(
		execute(execPath, [runner, ...files], {
			env: {
				...env,
				PATH: `${directory}${delimiter}${env.PATH}`,
				DOCKER_CONTEXT: 'default',
				TRENDIVIS_TEST_CALLS: calls,
				ANALYSIS_WORKER_KEY: 'test-only-key'
			}
		}),
		(error: Error & { stdout?: string; stderr?: string }) => {
			assert.equal(error.stdout, '');
			assert.match(error.stderr ?? '', /a local Docker socket/);
			return true;
		}
	);
	const invocations = (await readFile(calls, 'utf8')).trim().split('\n');
	assert.equal(invocations.length, 1);
	assert.deepEqual(JSON.parse(invocations[0]).slice(0, 2), ['context', 'inspect']);
});
