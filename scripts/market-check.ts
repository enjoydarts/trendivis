import process from 'node:process';
import { parseArgs } from 'node:util';
import { marketPreviewRequest, previewMarketHistory, ProviderError } from '@trendivis/providers';

try {
	const { values } = parseArgs({
		options: {
			provider: { type: 'string' },
			symbol: { type: 'string' },
			from: { type: 'string' },
			to: { type: 'string' },
			'max-calls': { type: 'string' },
			live: { type: 'boolean', default: false }
		}
	});
	const request = marketPreviewRequest(
		values.provider,
		values.symbol,
		values.from,
		values.to,
		values['max-calls']
	);
	if (!values.live) {
		process.stdout.write(JSON.stringify({ mode: 'dry-run', ...request, requests: 0 }) + '\n');
	} else {
		const keyName = request.provider === 'jquants' ? 'JQUANTS_API_KEY' : 'EODHD_API_TOKEN';
		const key = process.env[keyName];
		if (!key) {
			process.stderr.write(`Set ${keyName} in your local environment.\n`);
			process.exitCode = 1;
		} else {
			const report = await previewMarketHistory(request, key);
			process.stdout.write(JSON.stringify({ mode: 'live', ...report }) + '\n');
			if (report.bars === 0) process.exitCode = 2;
		}
	}
} catch (error) {
	const message =
		error instanceof ProviderError
			? `${error.code}: ${error.message}`
			: 'Use --provider, --symbol, --from and --to. Add --live only for a permitted provider check.';
	process.stderr.write(message + '\n');
	process.exitCode = 1;
}
