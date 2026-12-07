import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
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
	assert.match(stdout, /--decision-from[^\n]*--decision-through[^\n]*--label-as-of/);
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

const outcomeFlags = [
	'--decision-from',
	'2026-11-10',
	'--decision-through',
	'2026-11-10',
	'--label-as-of',
	'2026-11-18T08:00:00.000000Z'
];
const archiveNames = ['a', 'b'].map((letter) => `jp-replay-${letter.repeat(64)}.json`);

async function withoutDocker(directory: string) {
	const calls = join(directory, 'calls');
	await writeFile(
		join(directory, 'docker'),
		`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TRENDIVIS_TEST_CALLS, 'unexpected Docker call');
process.exit(1);
`,
		{ mode: 0o700 }
	);
	return {
		async rejects(args: string[], message: RegExp) {
			await assert.rejects(
				execute(execPath, [runner, ...args], {
					cwd: directory,
					env: {
						...env,
						PATH: `${directory}${delimiter}${env.PATH}`,
						DOCKER_CONTEXT: 'default',
						DOCKER_HOST: '',
						TRENDIVIS_TEST_CALLS: calls
					}
				}),
				(error: Error & { stdout?: string; stderr?: string }) => {
					assert.equal(error.stdout, '');
					assert.match(error.stderr ?? '', message);
					return true;
				}
			);
			await assert.rejects(readFile(calls), { code: 'ENOENT' });
		}
	};
}

test('validates archived outcome options and input count before reaching Docker', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'trendivis-historical-cli-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const verify = await withoutDocker(directory);
	const cases: [string[], RegExp][] = [
		[
			[...outcomeFlags.slice(0, 2), ...archiveNames],
			/--decision-from.*--decision-through.*--label-as-of/
		],
		[[...outcomeFlags, '--decision-from=2026-11-10', ...archiveNames], /--decision-from.*once/],
		[
			[...outcomeFlags.with(1, '2026-11-31'), ...archiveNames],
			/ordered window of JP trading sessions/
		],
		[
			[...outcomeFlags.with(1, '2026-11-14'), ...archiveNames],
			/ordered window of JP trading sessions/
		],
		[
			[...outcomeFlags.with(3, '2026-11-09'), ...archiveNames],
			/ordered window of JP trading sessions/
		],
		[
			[...outcomeFlags.with(5, '2026-11-18T08:00:00+09:00'), ...archiveNames],
			/valid UTC label cutoff/
		],
		[[...outcomeFlags.with(5, '9999-12-31T00:00:00Z'), ...archiveNames], /valid UTC label cutoff/],
		[[...outcomeFlags, ...Array<string>(127).fill(archiveNames[0])], /up to 126 files/],
		[[...outcomeFlags, archiveNames[0], 'unsafe-input.json'], /saved jp-replay/]
	];
	for (const [args, message] of cases) await verify.rejects(args, message);
});

test('enforces the 8 MiB opt-in boundary before starting local feature computation', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'trendivis-historical-cli-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const verify = await withoutDocker(directory);
	const first = join(directory, archiveNames[0]);
	const maxBytes = 8 * 1024 * 1024;
	await writeFile(first, 'invalid');
	await truncate(first, maxBytes + 1);
	await verify.rejects([...outcomeFlags, ...archiveNames], /Input file 1 exceeds 8 MiB/);
	await truncate(first, maxBytes);
	await verify.rejects([...outcomeFlags, ...archiveNames], /Invalid archived JP frame/);
});
