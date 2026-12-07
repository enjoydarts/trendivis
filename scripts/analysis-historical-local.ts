import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import {
	replayHistoricalArchive,
	type ArchivedReplayInput
} from '../apps/web/src/lib/server/v03/historical-archive-replay.ts';
import { calculateLocalAnalysis, resolveLocalAnalysisImage } from './analysis-local-compute.ts';

const filename = /^jp-replay-([a-f0-9]{64})\.json$/;
const usage = 'pnpm analysis:historical [--image <local-image>] <jp-replay-file> <jp-replay-file>…';

async function* loadFrames(paths: readonly string[], frameIds: readonly string[]) {
	for (const [index, path] of paths.entries()) {
		let bytes: Uint8Array;
		try {
			bytes = await readFile(path);
		} catch {
			throw new Error(`Could not open input file ${index + 1}.`);
		}
		yield { frameId: frameIds[index], bytes } satisfies ArchivedReplayInput;
	}
}

async function main() {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		options: {
			image: { type: 'string', default: 'trendivis-analysis-local' },
			help: { type: 'boolean', short: 'h' }
		},
		allowPositionals: true
	});
	if (values.help) {
		process.stdout.write(
			`${usage}\nUse the saved file names and pass inputs in trading-date order.\n`
		);
		return;
	}
	if (positionals.length < 2) throw new Error(`Provide at least two files. ${usage}`);
	const frameIds = positionals.map((path) => {
		const match = filename.exec(basename(path));
		if (!match) throw new Error('Use the saved jp-replay-<frame-id>.json input file names.');
		return match[1];
	});
	const image = await resolveLocalAnalysisImage(values.image);
	const result = await replayHistoricalArchive(loadFrames(positionals, frameIds), (input) =>
		calculateLocalAnalysis(input, image)
	);
	process.stdout.write(`${JSON.stringify({ workerImageId: image.id, ...result }, null, 2)}\n`);
}

try {
	await main();
} catch (cause) {
	process.stderr.write(`${cause instanceof Error ? cause.message : 'Historical replay failed.'}\n`);
	process.exitCode = 1;
}
