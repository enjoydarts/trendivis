import console from 'node:console';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';

const intervalMs = 10 * 60 * 1000;
const once = process.argv.includes('--once');
const schedules = [['JP', '0 8 * * *']];
if (process.argv.includes('--include-us')) schedules.push(['US', '5 16 * * *']);

async function trigger(market, cron) {
	const endpoint = new URL('/cdn-cgi/local/scheduled', 'http://127.0.0.1:8787');
	endpoint.searchParams.set('cron', cron);
	endpoint.searchParams.set('format', 'json');
	try {
		const response = await globalThis.fetch(endpoint, {
			signal: globalThis.AbortSignal.timeout(30_000)
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const { outcome } = await response.json();
		if (outcome !== 'ok') throw new Error('scheduled handler did not complete');
		console.log(`${new Date().toISOString()} ${market} daily trigger accepted`);
	} catch (error) {
		console.error(
			`${new Date().toISOString()} ${market} daily trigger unavailable: ${error.message}`
		);
		if (once) process.exitCode = 1;
	}
}

do {
	for (const [market, cron] of schedules) await trigger(market, cron);
	if (!once) await setTimeout(intervalMs - (Date.now() % intervalMs));
} while (!once);
