import { execFile } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const appDirectory = fileURLToPath(new URL('../apps/web/', import.meta.url));
const endpoint = new URL('/cdn-cgi/local/scheduled', 'http://127.0.0.1:8787');
endpoint.searchParams.set('cron', '7 16 * * *');
endpoint.searchParams.set('format', 'json');
const tickSpacing = 3_500;
const progressSpacing = 25_000;
const progressSql = `SELECT j.session_date AS session,j.status,j.expected_count AS expected,
	SUM(CASE WHEN s.status='complete' AND s.has_data=1 THEN 1 ELSE 0 END) AS saved,
	SUM(CASE WHEN s.status='complete' AND s.has_data=0 THEN 1 ELSE 0 END) AS withoutPrice,
	SUM(CASE WHEN s.status='failed' THEN 1 ELSE 0 END) AS failed
	FROM insights_us_etf_backfill_jobs j
	LEFT JOIN insights_us_etf_backfill_symbols s ON s.session_date=j.session_date
	GROUP BY j.session_date ORDER BY j.session_date DESC LIMIT 1`;

async function progress() {
	const { stdout } = await run(
		process.execPath,
		[
			'node_modules/wrangler/bin/wrangler.js',
			'd1',
			'execute',
			'DB',
			'--local',
			'--config',
			'wrangler.market-scan.jsonc',
			'--command',
			progressSql,
			'--json'
		],
		{ cwd: appDirectory, timeout: 20_000, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }
	);
	const row = JSON.parse(stdout)[0]?.results?.[0];
	if (row) console.log(`${new Date().toISOString()} ${JSON.stringify(row)}`);
	return row;
}

let nextProgress = 0;
let failures = 0;
for (;;) {
	const startedAt = Date.now();
	if (startedAt >= nextProgress) {
		const row = await progress();
		if (row?.status === 'complete' || row?.status === 'failed') {
			process.exitCode = row.failed ? 1 : 0;
			break;
		}
		nextProgress = Date.now() + progressSpacing;
	}
	try {
		const response = await globalThis.fetch(endpoint, {
			signal: globalThis.AbortSignal.timeout(90_000)
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		if ((await response.json()).outcome !== 'ok')
			throw new Error('Scheduled handler did not complete');
		failures = 0;
	} catch (error) {
		console.error(`${new Date().toISOString()} ${error.message}`);
		if (++failures >= 4) throw new Error('The local backfill trigger is unavailable');
	}
	await setTimeout(failures ? 10_000 : Math.max(0, tickSpacing - (Date.now() - startedAt)));
}
