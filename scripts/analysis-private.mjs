import { execFile } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import { parseArgs, TextEncoder } from 'node:util';

const resultLimit = 10_000_000;
const runIdPattern = /^[a-f0-9]{64}$/;

class WorkerResponseError extends Error {
	constructor(status) {
		super(`Private analysis Worker returned HTTP ${status}.`);
		this.status = status;
	}
}

function calculate(input, image, signal) {
	const env = { ...process.env };
	delete env.ANALYSIS_WORKER_KEY;
	return new Promise((resolve, reject) => {
		const docker = execFile(
			'docker',
			[
				'run',
				'--rm',
				'--pull=never',
				'--network',
				'none',
				'-i',
				image,
				'python',
				'-m',
				'engine.batch_runner'
			],
			{ env, signal, timeout: 240_000, maxBuffer: resultLimit, encoding: 'utf8' },
			(error, stdout) => {
				if (error)
					return reject(
						new Error('Offline Python computation failed. Check the local analysis image.')
					);
				try {
					return resolve(JSON.parse(stdout));
				} catch {
					return reject(new Error('Offline Python returned invalid JSON.'));
				}
			}
		);
		docker.stdin.on('error', reject);
		docker.stdin.end(JSON.stringify(input));
	});
}

async function main() {
	const { values } = parseArgs({
		options: {
			url: { type: 'string', default: 'http://localhost:5173' },
			run: { type: 'string' },
			'next-watchlist': { type: 'boolean' },
			image: { type: 'string', default: 'trendivis-analysis-local' },
			help: { type: 'boolean' }
		}
	});
	if (values.help) {
		process.stdout.write(
			'pnpm analysis:private (--run <id> | --next-watchlist) [--url <installation-origin>] [--image <local-image>]\n'
		);
		return;
	}
	let target;
	try {
		target = new URL(values.url);
	} catch {
		throw new Error('Use an HTTPS installation origin or http://localhost with an optional port.');
	}
	if (
		values.url.replace(/\/$/, '') !== target.origin ||
		(target.protocol !== 'https:' &&
			!(target.protocol === 'http:' && target.hostname === 'localhost')) ||
		!/^[\w][\w.:/@-]{0,255}$/.test(values.image)
	) {
		throw new Error('Use a valid installation origin and local Docker image.');
	}
	const nextWatchlist = values['next-watchlist'] ?? false;
	if (nextWatchlist ? values.run !== undefined : !runIdPattern.test(values.run ?? '')) {
		throw new Error('Choose one valid run ID or use --next-watchlist.');
	}
	const key = process.env.ANALYSIS_WORKER_KEY;
	if (!/^[a-zA-Z0-9_-]{32,128}$/.test(key ?? ''))
		throw new Error('Set ANALYSIS_WORKER_KEY for the trusted runner.');
	const path = '/api/v1/private-analysis/worker/';
	async function request(endpoint, data, cancellation) {
		const timeout = globalThis.AbortSignal.timeout(endpoint.endsWith('/finish') ? 100_000 : 20_000);
		const response = await globalThis.fetch(new URL(path + endpoint, target), {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body: JSON.stringify(data),
			redirect: 'error',
			cache: 'no-store',
			signal: cancellation ? globalThis.AbortSignal.any([timeout, cancellation]) : timeout
		});
		if (!response.ok) throw new WorkerResponseError(response.status);
		if (endpoint === 'claim-next' && response.status === 204) return null;
		try {
			return await response.json();
		} catch {
			throw new Error('Private analysis Worker returned invalid JSON.');
		}
	}

	const lease = await request(nextWatchlist ? 'claim-next' : `${values.run}/claim`, {});
	if (nextWatchlist && lease === null) {
		process.stdout.write('No private watchlist runs are ready.\n');
		return;
	}
	const runKey = nextWatchlist ? lease?.run?.runKey : values.run;
	const leaseToken = lease?.leaseToken;
	if (
		typeof runKey !== 'string' ||
		!runIdPattern.test(runKey) ||
		typeof leaseToken !== 'string' ||
		!leaseToken ||
		leaseToken.length > 128
	) {
		throw new Error('Private analysis Worker returned an invalid lease.');
	}
	function command(action, data, cancellation) {
		return request(`${runKey}/${action}`, data, cancellation);
	}
	try {
		const { manifestHash, input } = await command('input', { leaseToken });
		const stopHeartbeat = new globalThis.AbortController();
		const stopComputation = new globalThis.AbortController();
		const heartbeat = (async () => {
			while (!stopHeartbeat.signal.aborted) {
				await setTimeout(30_000, undefined, { signal: stopHeartbeat.signal });
				await command('heartbeat', { leaseToken }, stopHeartbeat.signal);
			}
		})();
		let result;
		try {
			result = await Promise.race([
				calculate(input, values.image, stopComputation.signal),
				heartbeat
			]);
		} finally {
			stopHeartbeat.abort();
			stopComputation.abort();
			await heartbeat.catch(() => undefined);
		}
		await command('heartbeat', { leaseToken });
		const body = { ...result, manifestHash, leaseToken };
		if (new TextEncoder().encode(JSON.stringify(body)).byteLength > resultLimit) {
			throw new Error('Offline Python result exceeds the submission limit.');
		}
		let run;
		try {
			run = await command('finish', body);
		} catch (error) {
			if (error instanceof WorkerResponseError && error.status < 500) throw error;
			run = await command('finish', body);
		}
		process.stdout.write(
			`${run.market} ${run.sessionDate} ${run.status} · ${run.completedCount}/${run.eligibleCount} processed\n`
		);
		if (run.status !== 'complete') process.exitCode = 1;
	} catch (error) {
		await command('fail', { leaseToken }).catch(() => undefined);
		throw error;
	}
}

try {
	await main();
} catch (error) {
	process.stderr.write(
		`Private analysis failed. ${error instanceof Error ? error.message : 'Unknown error.'}\n`
	);
	process.exitCode = 1;
}
