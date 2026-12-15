import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	readExchangeCalendarYears,
	refreshExchangeCalendars
} from '../../apps/web/src/lib/server/market-calendar-years.ts';
import {
	scheduledScanDate,
	scheduledUsEquitiesDate
} from '../../apps/web/src/lib/server/market-scan-schedule.ts';
import { usLiveSlot } from '../../apps/web/src/lib/server/insights/us-live-schedule.ts';

test('December imports the next year and the schedulers use the saved calendar after rollover', async () => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB']
	});
	try {
		const db = await runtime.getD1Database('DB');
		const migration = await readFile(
			new URL('../../migrations/068_exchange_calendar_years.sql', import.meta.url),
			'utf8'
		);
		await db.prepare(migration).run();
		const holidayRows = [
			["New Year's Day", 'January 3'],
			['Martin Luther King, Jr. Day', 'January 17'],
			["Washington's Birthday", 'February 21'],
			['Good Friday', 'April 14'],
			['Memorial Day', 'May 29'],
			['Juneteenth National Independence Day', 'June 19'],
			['Independence Day', 'July 4'],
			['Labor Day', 'September 4'],
			['Thanksgiving Day', 'November 23'],
			['Christmas Day', 'December 25']
		];
		const html = `<h1>Holidays &amp; Trading Hours</h1><table><tr><th>Holiday</th><th>2028</th></tr>${holidayRows.map(([name, date]) => `<tr><td>${name}</td><td>${date}</td></tr>`).join('')}</table><p>Each market will close early at 1:00 p.m. (Eastern Time) on Friday, November 24, 2028.</p>`;
		let requests = 0;
		const request: typeof fetch = async () => {
			requests++;
			return new Response(html, { headers: { 'content-type': 'text/html' } });
		};
		const now = Date.parse('2027-12-04T16:00:00Z');
		await refreshExchangeCalendars({ DB: db }, ['US'], now, request);
		await refreshExchangeCalendars({ DB: db }, ['US'], now, request);
		assert.equal(requests, 1);
		const years = await readExchangeCalendarYears(db);
		assert.equal(years.US?.[0]?.year, 2028);
		assert.equal(usLiveSlot(Date.parse('2028-01-03T14:45:00Z'), years), null);
		assert.equal(usLiveSlot(Date.parse('2028-01-04T14:45:00Z'), years)?.session, '2028-01-04');
		assert.equal(scheduledScanDate('US', Date.parse('2028-01-05T16:00:00Z'), years), '2028-01-04');
		assert.equal(scheduledUsEquitiesDate(Date.parse('2028-01-04T21:29:59Z'), years), '2027-12-31');
		assert.equal(scheduledUsEquitiesDate(Date.parse('2028-01-04T21:30:00Z'), years), '2028-01-04');
		assert.equal(usLiveSlot(Date.parse('2028-11-24T18:15:00Z'), years), null);
		assert.equal(scheduledUsEquitiesDate(Date.parse('2028-11-24T18:29:59Z'), years), '2028-11-22');
		assert.equal(scheduledUsEquitiesDate(Date.parse('2028-11-24T18:30:00Z'), years), '2028-11-24');
		await refreshExchangeCalendars(
			{ DB: db },
			['US'],
			now + 8 * 86_400_000,
			async () => new Response(null, { status: 503 })
		);
		assert.deepEqual(await readExchangeCalendarYears(db), years);
	} finally {
		await runtime.dispose();
	}
});
