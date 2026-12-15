import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchNyseCalendarYear } from './nyse-future-calendar.ts';

const calendarHtml = `<!doctype html>
<html><head><title>Holidays &amp; Trading Hours</title></head><body>
<h1>Holidays &amp; Trading Hours</h1>
<p>All NYSE markets observe U.S. holidays as listed below for 2026, 2027, and 2028.</p>
<table><thead><tr><th>Holiday<sup>1</sup></th><th>2026</th><th>2027</th><th>2028</th></tr></thead><tbody>
<tr><td>New Year’s Day</td><td>Thursday, January 1</td><td>Friday, January 1</td><td>—<sup>2</sup></td></tr>
<tr><td>Martin Luther King, Jr. Day</td><td>Monday, January 19</td><td>Monday, January 18</td><td>Monday, January 17</td></tr>
<tr><td>Washington's Birthday</td><td>Monday, February 16</td><td>Monday, February 15</td><td>Monday, February 21</td></tr>
<tr><td>Good Friday</td><td>Friday, April 3</td><td>Friday, March 26<sup>3</sup></td><td>Friday, April 14<sup>3</sup></td></tr>
<tr><td>Memorial Day</td><td>Monday, May 25</td><td>Monday, May 31</td><td>Monday, May 29</td></tr>
<tr><td>Juneteenth National Independence Day</td><td>Friday, June 19</td><td>Friday, June 18 (Juneteenth National Independence Day observed)</td><td>Monday, June 19</td></tr>
<tr><td>Independence Day</td><td>Friday, July 3 (Independence Day observed)</td><td>Monday, July 5 (Independence Day observed)</td><td>Tuesday, July 4<sup>5</sup></td></tr>
<tr><td>Labor Day</td><td>Monday, September 7</td><td>Monday, September 6</td><td>Monday, September 4</td></tr>
<tr><td>Thanksgiving Day</td><td>Thursday, November 26<sup>6</sup></td><td>Thursday, November 25<sup>6</sup></td><td>Thursday, November 23<sup>6</sup></td></tr>
<tr><td>Christmas Day</td><td>Friday, December 25<sup>7</sup></td><td>Friday, December 24 (Christmas Day observed)</td><td>Monday, December 25</td></tr>
</tbody></table>
<p>****** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Friday, November 27, 2026, November 26, 2027, and November 24, 2028 (the day after Thanksgiving).</p>
<p>******* Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Thursday, December 24, 2026.</p>
<p>***** Each market will close early at 1:00 p.m. (1:15 p.m. for eligible options) on Monday, July 3, 2028.</p>
</body></html>`;

function fetchCalendar(body: string, contentType = 'text/html; charset=utf-8') {
	return async (input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(String(input), 'https://www.nyse.com/trade/hours-calendars');
		assert.equal(new Headers(init?.headers).get('accept'), 'text/html');
		assert.ok(init?.signal);
		return new Response(body, { headers: { 'content-type': contentType } });
	};
}

test('reads official holiday and early close dates from the selected year column', async () => {
	const calendar = await fetchNyseCalendarYear(2027, fetchCalendar(calendarHtml) as typeof fetch);
	assert.deepEqual(calendar.holidays, [
		'2027-01-01',
		'2027-01-18',
		'2027-02-15',
		'2027-03-26',
		'2027-05-31',
		'2027-06-18',
		'2027-07-05',
		'2027-09-06',
		'2027-11-25',
		'2027-12-24'
	]);
	assert.deepEqual(calendar.earlyCloses, { '2027-11-26': '13:00' });
});

test('recognizes early close notices for other years and a year without an observed New Year holiday', async () => {
	const calendar2026 = await fetchNyseCalendarYear(
		2026,
		fetchCalendar(calendarHtml) as typeof fetch
	);
	assert.deepEqual(calendar2026.earlyCloses, {
		'2026-11-27': '13:00',
		'2026-12-24': '13:00'
	});
	const calendar2028 = await fetchNyseCalendarYear(
		2028,
		fetchCalendar(calendarHtml) as typeof fetch
	);
	assert.equal(calendar2028.holidays.length, 9);
	assert.deepEqual(calendar2028.earlyCloses, {
		'2028-07-03': '13:00',
		'2028-11-24': '13:00'
	});
});

test('fails closed when the page does not cover the requested year or has an incomplete calendar', async () => {
	await assert.rejects(
		() => fetchNyseCalendarYear(2029, fetchCalendar(calendarHtml) as typeof fetch),
		/does not include 2029/
	);
	await assert.rejects(
		() => fetchNyseCalendarYear(2027, fetchCalendar('<html>maintenance</html>') as typeof fetch),
		/could not be identified/
	);
	await assert.rejects(
		() =>
			fetchNyseCalendarYear(
				2027,
				fetchCalendar(
					calendarHtml.replace('Monday, January 18', 'Tuesday, January 18')
				) as typeof fetch
			),
		/invalid holiday date/
	);
	await assert.rejects(
		() =>
			fetchNyseCalendarYear(2027, fetchCalendar(calendarHtml, 'application/json') as typeof fetch),
		/not HTML/
	);
});

test('rejects bad years and unsuccessful source responses', async () => {
	await assert.rejects(() =>
		fetchNyseCalendarYear(2101, fetchCalendar(calendarHtml) as typeof fetch)
	);
	await assert.rejects(
		() =>
			fetchNyseCalendarYear(
				2027,
				(async () => new Response('unavailable', { status: 503 })) as typeof fetch
			),
		/request failed \(503\)/
	);
	await assert.rejects(
		() =>
			fetchNyseCalendarYear(
				2027,
				(async () =>
					new Response('x'.repeat(1_000_001), {
						headers: { 'content-type': 'text/html' }
					})) as typeof fetch
			),
		/too large/
	);
});
