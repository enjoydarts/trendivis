import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import { parseArgs, TextEncoder } from 'node:util';
import { calculateLocalAnalysis, localAnalysisResultLimit } from './analysis-local-compute.ts';

const digestPattern = /^[a-f0-9]{64}$/;

class WorkerResponseError extends Error {
	constructor(status) {
		super(`Private analysis Worker returned HTTP ${status}.`);
		this.status = status;
	}
}

async function calculateWithHeartbeat(input, image, renew) {
	const stopHeartbeat = new globalThis.AbortController();
	const stopComputation = new globalThis.AbortController();
	const heartbeat = (async () => {
		while (!stopHeartbeat.signal.aborted) {
			await setTimeout(30_000, undefined, { signal: stopHeartbeat.signal });
			await renew(stopHeartbeat.signal);
		}
	})();
	try {
		return await Promise.race([
			calculateLocalAnalysis(input, image, stopComputation.signal),
			heartbeat
		]);
	} finally {
		stopHeartbeat.abort();
		stopComputation.abort();
		await heartbeat.catch(() => undefined);
	}
}

async function retryOnce(operation) {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof WorkerResponseError && error.status < 500) throw error;
		return operation();
	}
}

function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nextPart(work, manifestHash, partCount, previousIndex) {
	if (!isRecord(work) || work.protocol !== 2 || work.partCount !== partCount) {
		throw new Error('Private analysis Worker changed the chunk protocol or part count.');
	}
	if (work.manifestHash !== manifestHash) {
		throw new Error('Private analysis Worker changed the input manifest.');
	}
	const { part } = work;
	if (part === null) return null;
	if (
		!isRecord(part) ||
		!Number.isSafeInteger(part.index) ||
		part.index < 0 ||
		part.index >= partCount ||
		!isRecord(part.input)
	) {
		throw new Error('Private analysis Worker returned an invalid part.');
	}
	if (part.index <= previousIndex) {
		throw new Error('Private analysis Worker repeated or moved back to an earlier part.');
	}
	return part;
}

function finalizationProgress(status, data, manifestHash, partCount) {
	if (
		status !== 202 ||
		!isRecord(data) ||
		data.state !== 'finalizing' ||
		!['rank_inputs', 'ranked_shards', 'partial_summary'].includes(data.phase) ||
		data.manifestHash !== manifestHash ||
		data.partCount !== partCount ||
		!Number.isSafeInteger(data.completedParts) ||
		data.completedParts < 0 ||
		data.completedParts > partCount
	) {
		throw new Error('Private analysis Worker returned invalid finalization progress.');
	}
	return data;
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
	if (nextWatchlist ? values.run !== undefined : !digestPattern.test(values.run ?? '')) {
		throw new Error('Choose one valid run ID or use --next-watchlist.');
	}
	const key = process.env.ANALYSIS_WORKER_KEY;
	if (!/^[a-zA-Z0-9_-]{32,128}$/.test(key ?? ''))
		throw new Error('Set ANALYSIS_WORKER_KEY for the trusted runner.');
	const path = '/api/v1/private-analysis/worker/';
	async function request(endpoint, body, cancellation) {
		const savesResult = endpoint.endsWith('/part') || endpoint.endsWith('/finish');
		const timeout = globalThis.AbortSignal.timeout(savesResult ? 100_000 : 20_000);
		const response = await globalThis.fetch(new URL(path + endpoint, target), {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body,
			redirect: 'error',
			cache: 'no-store',
			signal: cancellation ? globalThis.AbortSignal.any([timeout, cancellation]) : timeout
		});
		if (!response.ok) throw new WorkerResponseError(response.status);
		if (response.status === 204 && (endpoint === 'claim-next' || endpoint.endsWith('/part'))) {
			return { status: response.status, data: null };
		}
		try {
			return { status: response.status, data: await response.json() };
		} catch {
			throw new Error('Private analysis Worker returned invalid JSON.');
		}
	}

	const { data: lease } = await request(nextWatchlist ? 'claim-next' : `${values.run}/claim`, '{}');
	if (nextWatchlist && lease === null) {
		process.stdout.write('No private watchlist runs are ready.\n');
		return;
	}
	const runKey = nextWatchlist ? lease?.run?.runKey : values.run;
	const leaseToken = lease?.leaseToken;
	if (
		typeof runKey !== 'string' ||
		!digestPattern.test(runKey) ||
		typeof leaseToken !== 'string' ||
		!leaseToken ||
		leaseToken.length > 128
	) {
		throw new Error('Private analysis Worker returned an invalid lease.');
	}
	function command(action, data, cancellation) {
		return request(`${runKey}/${action}`, JSON.stringify(data), cancellation);
	}
	function renew(cancellation) {
		return command('heartbeat', { leaseToken }, cancellation);
	}
	async function readInput() {
		const { data } = await retryOnce(() => command('input', { leaseToken }));
		return data;
	}
	function submit(action, data) {
		const body = JSON.stringify(data);
		if (new TextEncoder().encode(body).byteLength > localAnalysisResultLimit) {
			throw new Error('Offline Python result exceeds the submission limit.');
		}
		// The Worker can acknowledge the exact same submission after a lost response.
		return retryOnce(() => request(`${runKey}/${action}`, body));
	}
	async function finalizeChunks(manifestHash, partCount) {
		const body = { leaseToken, manifestHash, finalization: 'incremental', partialSummary: true };
		let previous;
		let replayed = false;
		for (;;) {
			await renew().catch((error) => {
				// Finish can replay a concurrent completion after its heartbeat loses the lease.
				if (!(error instanceof WorkerResponseError) || error.status !== 409) throw error;
			});
			const { status, data } = await submit('finish', body);
			if (status === 200) {
				if (
					!isRecord(data) ||
					!['complete', 'partial', 'failed'].includes(data.status) ||
					(previous?.phase === 'partial_summary' && data.status === 'complete')
				) {
					throw new Error('Private analysis Worker returned an invalid completed run.');
				}
				return data;
			}
			const progress = finalizationProgress(status, data, manifestHash, partCount);
			if (previous) {
				if ((previous.phase === 'partial_summary') !== (progress.phase === 'partial_summary')) {
					throw new Error('Private analysis Worker changed finalization path.');
				}
				const samePhase = previous.phase === progress.phase;
				if (
					(samePhase && progress.completedParts < previous.completedParts) ||
					(!samePhase && previous.phase === 'ranked_shards')
				) {
					throw new Error('Private analysis Worker moved backward during finalization.');
				}
				const repeated = samePhase && progress.completedParts === previous.completedParts;
				if (replayed && repeated) {
					throw new Error('Private analysis Worker stopped advancing finalization.');
				}
				replayed = repeated;
			}
			previous = progress;
		}
	}
	try {
		const work = await readInput();
		if (
			!isRecord(work) ||
			typeof work.manifestHash !== 'string' ||
			!digestPattern.test(work.manifestHash)
		) {
			throw new Error('Private analysis Worker returned an invalid input manifest.');
		}
		const { manifestHash } = work;
		let run;
		if (work.protocol === undefined && isRecord(work.input)) {
			const result = await calculateWithHeartbeat(work.input, values.image, renew);
			await renew();
			({ data: run } = await submit('finish', { ...result, manifestHash, leaseToken }));
		} else if (work.protocol === 2 && Number.isSafeInteger(work.partCount) && work.partCount > 0) {
			const { partCount } = work;
			let part = nextPart(work, manifestHash, partCount, -1);
			while (part) {
				const { snapshots, failures, partitions } = await calculateWithHeartbeat(
					part.input,
					values.image,
					renew
				);
				await renew();
				await submit('part', {
					leaseToken,
					manifestHash,
					partIndex: part.index,
					snapshots,
					failures,
					partitions
				});
				part = nextPart(await readInput(), manifestHash, partCount, part.index);
			}
			run = await finalizeChunks(manifestHash, partCount);
		} else {
			throw new Error('Private analysis Worker returned an unsupported input protocol.');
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
