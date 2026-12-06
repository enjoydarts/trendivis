import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: {
		url: { type: 'string', default: 'http://127.0.0.1:5173' },
		market: { type: 'string', default: 'all' },
		session: { type: 'string' },
		image: { type: 'string', default: 'trendivis-analysis-local' }
	}
});
const target = new URL(values.url);
if (
	target.protocol !== 'http:' ||
	target.hostname !== '127.0.0.1' ||
	target.username ||
	target.password ||
	!['JP', 'US', 'all'].includes(values.market) ||
	values.image.startsWith('-')
) {
	throw new Error('Use a loopback HTTP URL, a fixture market, and a local Docker image.');
}

async function request(path, data) {
	const options =
		data === undefined
			? {}
			: {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(data)
				};
	const response = await globalThis.fetch(new URL('/api/v1/analysis/' + path, target), {
		...options,
		signal: globalThis.AbortSignal.timeout(120_000)
	});
	const payload = await response.json();
	if (!response.ok) throw new Error(payload.error?.message ?? `Analysis HTTP ${response.status}`);
	return payload;
}

for (const market of values.market === 'all' ? ['JP', 'US'] : [values.market]) {
	let run = await request('runs', { market, session: values.session });
	const path = 'runs/' + encodeURIComponent(run.runKey);
	if (run.status === 'complete') {
		process.stdout.write(
			`${market} ${run.sessionDate} already completed · ${run.candidateCount} candidates\n`
		);
		continue;
	}
	if (run.status === 'partial' || run.status === 'failed') {
		run = await request(path + '/retry', {});
	}
	if (run.retryAfterAt) {
		await setTimeout(Math.max(0, Date.parse(run.retryAfterAt) - Date.now()));
	}
	const lease = await request(path + '/claim', {});
	try {
		const input = await request(path + '/input');
		const result = spawnSync(
			'docker',
			[
				'run',
				'--rm',
				'--pull=never',
				'--network',
				'none',
				'-i',
				values.image,
				'python',
				'-m',
				'engine.batch_runner'
			],
			{
				input: JSON.stringify(input),
				encoding: 'utf8',
				timeout: 110_000,
				maxBuffer: 14_000_000
			}
		);
		if (result.error || result.status !== 0)
			throw new Error('Local Python analysis failed. Check the probe image.');
		run = await request(path + '/finish', {
			...JSON.parse(result.stdout),
			leaseToken: lease.leaseToken
		});
		process.stdout.write(
			`${market} ${run.sessionDate} ${run.status} · ${run.completedCount}/${run.eligibleCount} processed · ${run.candidateCount} candidates\n`
		);
		if (run.status !== 'complete') process.exitCode = 1;
	} catch (error) {
		await request(path + '/fail', { leaseToken: lease.leaseToken }).catch(() => undefined);
		throw error;
	}
}
