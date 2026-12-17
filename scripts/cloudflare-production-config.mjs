import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.TRENDIVIS_D1_DATABASE_ID;
const collectionEnabled = process.env.TRENDIVIS_COLLECTION_ENABLED ?? '';
const renewal = (key, fallback) => {
	const value = process.env[key] || fallback;
	if (value !== 'true' && value !== 'false') throw new Error(`${key} must be true or false`);
	return value === 'true' ? 'enabled' : 'disabled';
};
const renewalHome = renewal('TRENDIVIS_RENEWAL_HOME_ENABLED', 'true');
const renewalJobs = renewal('TRENDIVIS_RENEWAL_JOBS_ENABLED', 'true');
const renewalNews = renewal('TRENDIVIS_RENEWAL_NEWS_ENABLED', 'false');
const jquantsIndices = renewal('TRENDIVIS_JQUANTS_INDEX_ENABLED', 'false');
if (!/^[\da-f]{32}$/i.test(accountId ?? '')) throw new Error('Invalid CLOUDFLARE_ACCOUNT_ID');
if (
	!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(databaseId ?? '') ||
	databaseId === '00000000-0000-4000-8000-000000000001'
) {
	throw new Error('Set TRENDIVIS_D1_DATABASE_ID to the production D1 database ID');
}
if (!['', 'true', 'false'].includes(collectionEnabled)) {
	throw new Error('TRENDIVIS_COLLECTION_ENABLED must be true or false');
}

const webDirectory = fileURLToPath(new URL('../apps/web/', import.meta.url));
const output = resolve(process.argv[2] ?? join(webDirectory, '.production'));
const fromOutput = (path) => relative(output, resolve(webDirectory, path));
const domain = 'app.trendivis.com';
const mode = collectionEnabled === 'true' ? 'live' : 'disabled';
const productionQueue = (queue) => queue.replace(/-local$/, '-production');
const vars = {
	AUTH_ORIGIN: `https://${domain}`,
	INSIGHTS_MODE: 'private',
	INSIGHTS_EODHD_MODE: 'bulk',
	INSIGHTS_JP_HISTORY_BOOTSTRAP: collectionEnabled === 'true' ? 'enabled' : 'disabled',
	INSIGHTS_US_BULK_HISTORY_MODE: collectionEnabled === 'true' ? 'enabled' : 'disabled',
	MARKET_SCAN_MODE: mode,
	MARKET_BACKFILL_MODE: mode,
	MARKET_TOPIX_MODE: mode
};

const web = JSON.parse(await readFile(join(webDirectory, 'wrangler.jsonc'), 'utf8'));
const market = JSON.parse(await readFile(join(webDirectory, 'wrangler.market-scan.jsonc'), 'utf8'));
const shared = {
	account_id: accountId,
	analytics_engine_datasets: [{ binding: 'D1_USAGE', dataset: 'trendivis_d1_usage' }],
	d1_databases: [
		{
			binding: 'DB',
			database_name: 'trendivis-production',
			database_id: databaseId,
			migrations_dir: fromOutput('../../migrations')
		}
	],
	r2_buckets: [{ binding: 'HISTORY', bucket_name: 'trendivis-production-history' }]
};

const marketProducers = market.queues.producers.map((producer) => ({
	...producer,
	queue: productionQueue(producer.queue)
}));
const marketConsumers = market.queues.consumers.map(({ dead_letter_queue, ...consumer }) => ({
	...consumer,
	queue: productionQueue(consumer.queue),
	...(dead_letter_queue ? { dead_letter_queue: productionQueue(dead_letter_queue) } : {})
}));
const marketQueueVars = Object.fromEntries(
	Object.entries(market.vars)
		.filter(([key]) => key.endsWith('_NAME'))
		.map(([key, queue]) => [key, productionQueue(queue)])
);
const webConfig = {
	...web,
	...shared,
	$schema: fromOutput(web.$schema),
	name: 'trendivis-production',
	main: fromOutput(web.main),
	routes: [{ pattern: domain, custom_domain: true }],
	assets: { ...web.assets, directory: fromOutput(web.assets.directory) },
	vars: { ...vars, RENEWAL_HOME: renewalHome, RENEWAL_NEWS: renewalNews },
	queues: { producers: marketProducers }
};
const marketConfig = {
	...market,
	...shared,
	$schema: fromOutput(market.$schema),
	name: 'trendivis-market-scan-production',
	main: fromOutput(market.main),
	vars: {
		...vars,
		...marketQueueVars,
		D1_ACCOUNT_ID: accountId,
		MARKET_INDEX_MODE: mode,
		MARKET_JQUANTS_INDEX_ENABLED: jquantsIndices,
		RENEWAL_JOBS: renewalJobs,
		INSIGHTS_US_LIVE_MODE: mode === 'live' ? 'enabled' : 'disabled'
	},
	triggers: { crons: mode === 'live' ? [...market.triggers.crons, '5 16 * * *'] : [] },
	queues: { producers: marketProducers, consumers: marketConsumers }
};

await mkdir(output, { recursive: true });
await Promise.all([
	writeFile(join(output, 'wrangler.production.json'), `${JSON.stringify(webConfig, null, 2)}\n`),
	writeFile(
		join(output, 'wrangler.market-scan.production.json'),
		`${JSON.stringify(marketConfig, null, 2)}\n`
	)
]);
