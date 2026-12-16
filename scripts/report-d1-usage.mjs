#!/usr/bin/env node
import process from 'node:process';

export { buildUsageSql, summarize } from '../apps/web/src/lib/server/d1-report.ts';
import { buildUsageSql, summarize } from '../apps/web/src/lib/server/d1-report.ts';

function option(name) {
	const index = process.argv.indexOf(name);
	return index === -1 ? undefined : process.argv[index + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const from = option('--from') ?? new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
	const until = option('--until');
	const sql = buildUsageSql({
		from,
		until,
		dataset: option('--dataset') ?? 'trendivis_d1_usage',
		workload: option('--workload')
	});
	if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN)
		throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
	const response = await globalThis.fetch(
		`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/analytics_engine/sql`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
				'Content-Type': 'text/plain'
			},
			body: sql
		}
	);
	if (!response.ok) throw new Error(`Analytics Engine query failed with HTTP ${response.status}`);
	const payload = await response.json();
	if (!Array.isArray(payload.data) || !payload.data.length)
		throw new Error('No usage telemetry in requested interval');
	const report = summarize(payload.data, {
		readPrice: Number(option('--read-price') ?? 0.001),
		writePrice: Number(option('--write-price') ?? 1),
		readAllowance: Number(option('--read-allowance') ?? 0),
		writeAllowance: Number(option('--write-allowance') ?? 0),
		readAlert: Number(option('--read-alert') ?? 1_000_000_000),
		writeAlert: Number(option('--write-alert') ?? 5_000_000),
		growthAlert: Number(option('--growth-alert') ?? 2)
	});
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	if (report.anomaly || report.unknownCoverage.sampleWeightMissing) process.exitCode = 2;
}
