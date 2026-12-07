import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import {
	evaluateHistoricalArchiveOutcomes,
	HISTORICAL_ARCHIVE_OUTCOME_MAX_FILE_BYTES,
	validateHistoricalArchiveOutcomeOptions
} from '../apps/web/src/lib/server/v03/historical-archive-outcomes.ts';
import {
	replayHistoricalArchive,
	type ArchivedReplayInput
} from '../apps/web/src/lib/server/v03/historical-archive-replay.ts';
import { calculateLocalAnalysis, resolveLocalAnalysisImage } from './analysis-local-compute.ts';

const filename = /^jp-replay-([a-f0-9]{64})\.json$/;
const usage = 'pnpm analysis:historical [--image <local-image>] <jp-replay-file> <jp-replay-file>…';
const outcomeFlags = ['decision-from', 'decision-through', 'label-as-of'] as const;

async function readBoundedFile(path: string) {
	// A FIFO must not block while the open file is checked.
	const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const limit = HISTORICAL_ARCHIVE_OUTCOME_MAX_FILE_BYTES;
		const stats = await file.stat();
		if (!stats.isFile()) throw new Error('Expected a regular input file.');
		if (stats.size > limit) return null;

		const bytes = Buffer.allocUnsafe(limit + 1);
		let length = 0;
		while (length < bytes.length) {
			const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		return length > limit ? null : bytes.subarray(0, length);
	} finally {
		await file.close();
	}
}

async function* loadFrames(paths: readonly string[], frameIds: readonly string[], bounded = false) {
	for (const [index, path] of paths.entries()) {
		let bytes: Uint8Array | null;
		try {
			bytes = await (bounded ? readBoundedFile(path) : readFile(path));
		} catch {
			throw new Error(`Could not open input file ${index + 1}.`);
		}
		if (!bytes) {
			const limitMiB = HISTORICAL_ARCHIVE_OUTCOME_MAX_FILE_BYTES / 1024 ** 2;
			throw new Error(`Input file ${index + 1} exceeds ${limitMiB} MiB.`);
		}
		yield { frameId: frameIds[index], bytes } satisfies ArchivedReplayInput;
	}
}

async function main() {
	const { values, positionals, tokens } = parseArgs({
		args: process.argv.slice(2),
		options: {
			image: { type: 'string', default: 'trendivis-analysis-local' },
			help: { type: 'boolean', short: 'h' },
			'decision-from': { type: 'string' },
			'decision-through': { type: 'string' },
			'label-as-of': { type: 'string' }
		},
		allowPositionals: true,
		tokens: true
	});
	if (values.help) {
		process.stdout.write(
			`${usage}\nUse the saved file names and pass inputs in trading-date order.\n` +
				'Add --decision-from <JP-date> --decision-through <JP-date> --label-as-of <UTC-instant> to evaluate archived outcomes.\n'
		);
		return;
	}

	const outcomeOptions = outcomeFlags.filter((flag) => values[flag] !== undefined);
	for (const flag of outcomeOptions) {
		if (tokens.filter((token) => token.kind === 'option' && token.name === flag).length > 1)
			throw new Error(`Use --${flag} at most once.`);
	}
	const decisionFrom = values['decision-from'];
	const decisionThrough = values['decision-through'];
	const labelAsOf = values['label-as-of'];
	if (
		outcomeOptions.length > 0 &&
		(decisionFrom === undefined || decisionThrough === undefined || labelAsOf === undefined)
	) {
		throw new Error('Provide --decision-from, --decision-through, and --label-as-of together.');
	}
	const options =
		decisionFrom !== undefined && decisionThrough !== undefined && labelAsOf !== undefined
			? validateHistoricalArchiveOutcomeOptions(
					{ decisionFrom, decisionThrough, labelAsOf },
					positionals.length
				)
			: null;
	if (positionals.length < 2) throw new Error(`Provide at least two files. ${usage}`);
	const frameIds = positionals.map((path) => {
		const match = filename.exec(basename(path));
		if (!match) throw new Error('Use the saved jp-replay-<frame-id>.json input file names.');
		return match[1];
	});

	let localImage: ReturnType<typeof resolveLocalAnalysisImage> | undefined;
	const resolveImage = () => (localImage ??= resolveLocalAnalysisImage(values.image));
	if (!options) await resolveImage();
	const frames = loadFrames(positionals, frameIds, options !== null);
	const calculate = async (input: Parameters<typeof calculateLocalAnalysis>[0]) =>
		calculateLocalAnalysis(input, await resolveImage());
	const result = options
		? await evaluateHistoricalArchiveOutcomes(frames, calculate, options)
		: await replayHistoricalArchive(frames, calculate);
	process.stdout.write(
		`${JSON.stringify({ workerImageId: (await resolveImage()).id, ...result }, null, 2)}\n`
	);
}

try {
	await main();
} catch (cause) {
	process.stderr.write(`${cause instanceof Error ? cause.message : 'Historical replay failed.'}\n`);
	process.exitCode = 1;
}
