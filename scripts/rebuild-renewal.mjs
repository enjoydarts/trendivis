import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { parseArgs } from 'node:util';
import { getPlatformProxy } from '../apps/web/node_modules/wrangler/wrangler-dist/cli.js';
import { isProviderSession } from '@trendivis/providers';
import { readExchangeCalendarYears } from '../apps/web/src/lib/server/market-calendar-years.ts';
import { advanceRenewalEditions } from '../apps/web/src/lib/server/insights/renewal-store.ts';

const { values } = parseArgs({
	options: {
		market: { type: 'string' },
		from: { type: 'string' },
		to: { type: 'string' },
		persist: { type: 'string' },
		'dry-run': { type: 'boolean' },
		'failed-only': { type: 'boolean' },
		verify: { type: 'boolean' },
		chunks: { type: 'string' }
	}
});
if (values.market && !['JP', 'US'].includes(values.market))
	throw new Error('Use --market JP or US');
if (
	(values.from && !isProviderSession(values.from)) ||
	(values.to && !isProviderSession(values.to)) ||
	(values.from && values.to && values.from > values.to)
)
	throw new Error('Use a valid --from/--to YYYY-MM-DD range');
const chunks = Number(values.chunks ?? '12');
if (!Number.isInteger(chunks) || chunks < 1 || chunks > 100) throw new Error('Use --chunks 1–100');
if (!values.persist) throw new Error('Specify a local Wrangler v3 state directory with --persist');

const proxy = await getPlatformProxy({
	configPath: fileURLToPath(new URL('../apps/web/wrangler.jsonc', import.meta.url)),
	envFiles: [],
	remoteBindings: false,
	persist: { path: values.persist }
});
try {
	const { DB, HISTORY } = proxy.env;
	const inventory = async () =>
		DB.prepare(
			`
		SELECT s.market,s.session,s.snapshot_id,s.company_count,
			coalesce(e.status,'pending') AS status,coalesce(e.next_chunk,0) AS processed,s.chunk_count,
			coalesce(e.failures,0) AS failures,
			(SELECT count(*) FROM renewal_coverage c WHERE c.snapshot_id=s.snapshot_id) AS coverage_count
		FROM insights_snapshots s
		JOIN insights_latest_snapshots p ON p.market=s.market AND p.mode=s.mode
		JOIN insights_snapshots latest ON latest.snapshot_id=p.snapshot_id
		LEFT JOIN renewal_editions e USING(snapshot_id)
		WHERE s.status='complete' AND (?1 IS NULL OR s.market=?1)
			AND s.session>=coalesce(?2,date(latest.session,'-32 days')) AND (?3 IS NULL OR s.session<=?3)
			AND (?4=0 OR e.failures>0)
		ORDER BY s.market,s.session,s.source_cutoff
	`
		)
			.bind(
				values.market ?? null,
				values.from ?? null,
				values.to ?? null,
				values['failed-only'] ? 1 : 0
			)
			.all();
	const before = await inventory();
	console.log(JSON.stringify({ local: true, snapshots: before.results }, null, 2));
	if (values.verify) {
		const invalid = before.results.filter(
			(row) => row.status === 'complete' && row.coverage_count !== row.company_count
		);
		console.log(JSON.stringify({ checked: before.results.length, invalid }, null, 2));
		if (invalid.length) process.exitCode = 1;
	} else if (!values['dry-run']) {
		await advanceRenewalEditions(DB, HISTORY, await readExchangeCalendarYears(DB), chunks, {
			market: values.market,
			from: values.from,
			to: values.to,
			failedOnly: values['failed-only']
		});
		console.log(JSON.stringify({ local: true, after: (await inventory()).results }, null, 2));
	}
} finally {
	await proxy.dispose();
}
