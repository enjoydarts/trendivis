import process from 'node:process';
import { parseArgs } from 'node:util';
import { marketPreviewRequest, ProviderError } from '@trendivis/providers';

try {
	const { values } = parseArgs({
		options: {
			provider: { type: 'string' },
			symbol: { type: 'string' },
			from: { type: 'string' },
			to: { type: 'string' },
			'max-calls': { type: 'string' }
		}
	});
	const request = marketPreviewRequest(
		values.provider,
		values.symbol,
		values.from,
		values.to,
		values['max-calls']
	);
	process.stdout.write(JSON.stringify({ mode: 'dry-run', ...request, requests: 0 }) + '\n');
} catch (error) {
	const message =
		error instanceof ProviderError
			? `${error.code}: ${error.message}`
			: 'Use --provider, --symbol, --from and --to. Open Data connections in Trendivis to check a provider.';
	process.stderr.write(message + '\n');
	process.exitCode = 1;
}
