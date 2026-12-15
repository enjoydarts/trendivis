import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderError } from './live-http.ts';
import { fetchJquantsCalendarYear } from './jquants-calendar-year.ts';

function rowsForYear(year: number, changeAt?: { date: string; holDiv: string }) {
	const days = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
	return Array.from({ length: days }, (_, offset) => {
		const date = new Date(Date.UTC(year, 0, 1 + offset)).toISOString().slice(0, 10);
		return { Date: date, HolDiv: date === changeAt?.date ? changeAt.holDiv : '1' };
	});
}

test('fetches a complete J-Quants calendar year through authenticated pagination', async () => {
	const rows = rowsForYear(2028);
	let calls = 0;
	const result = await fetchJquantsCalendarYear(2028, 'test-key', async (input, init) => {
		calls++;
		const url = new URL(String(input));
		assert.equal(url.origin, 'https://api.jquants.com');
		assert.equal(url.pathname, '/v2/markets/calendar');
		assert.equal(url.searchParams.get('from'), '2028-01-01');
		assert.equal(url.searchParams.get('to'), '2028-12-31');
		assert.equal(new Headers(init?.headers).get('x-api-key'), 'test-key');
		if (calls === 1) {
			assert.equal(url.searchParams.has('pagination_key'), false);
			return Response.json({ data: rows.slice(0, 200), pagination_key: 'next-page' });
		}
		assert.equal(url.searchParams.get('pagination_key'), 'next-page');
		return Response.json({ data: rows.slice(200) });
	});
	assert.equal(calls, 2);
	assert.deepEqual(result, { holidays: [], earlyCloses: {} });
});

test('rejects missing and duplicated dates in a calendar year', async () => {
	const incomplete = rowsForYear(2028).slice(1);
	await assert.rejects(
		fetchJquantsCalendarYear(2028, 'test-key', async () => Response.json({ data: incomplete })),
		(error: unknown) => error instanceof ProviderError && error.code === 'invalid_response'
	);
	const duplicate = rowsForYear(2028);
	duplicate[5] = duplicate[4]!;
	await assert.rejects(
		fetchJquantsCalendarYear(2028, 'test-key', async () => Response.json({ data: duplicate })),
		(error: unknown) => error instanceof ProviderError && error.code === 'invalid_response'
	);
});

test('rejects a future half-day until a verified close time is available', async () => {
	const rows = rowsForYear(2028, { date: '2028-12-29', holDiv: '2' });
	await assert.rejects(
		fetchJquantsCalendarYear(2028, 'test-key', async () => Response.json({ data: rows })),
		(error: unknown) => error instanceof ProviderError && error.code === 'invalid_response'
	);
});

test('maps an official pre-2010 half-day to the documented morning close', async () => {
	const rows = rowsForYear(2009, { date: '2009-12-30', holDiv: '2' });
	const result = await fetchJquantsCalendarYear(2009, 'test-key', async () =>
		Response.json({ data: rows })
	);
	assert.equal(result.earlyCloses['2009-12-30'], '11:00');
});
