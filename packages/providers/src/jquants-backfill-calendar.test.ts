import assert from 'node:assert/strict';
import test from 'node:test';
import {
	JQUANTS_BACKFILL_CALENDAR_LIMITS,
	jquantsBackfillEligibleRange,
	parseJquantsBackfillCalendarCsv,
	validateJquantsBackfillRange
} from './jquants-backfill-calendar.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const range = { from: '2024-11-02', to: '2024-11-05' };
const rows = '2024-11-02,3\n2024-11-03,0\n2024-11-04,2\n2024-11-05,1\n';

test('validates every civil day, uses only TSE session divisions and fingerprints canonical evidence', async () => {
	const first = await parseJquantsBackfillCalendarCsv(encode('Date,HolDiv\n' + rows), range);
	const second = await parseJquantsBackfillCalendarCsv(
		encode('\uFEFF"Date","HolidayDivision"\r\n2024-11-01,1\r\n' + rows.replaceAll('\n', '\r\n')),
		range
	);
	assert.deepEqual(first.sessions, ['2024-11-04', '2024-11-05']);
	assert.deepEqual(first.halfDays, ['2024-11-04']);
	assert.equal(first.source, 'jquants-calendar-csv');
	assert.equal(first.digest, second.digest);
	assert.notEqual(first.inputSha256, second.inputSha256);
	assert.match(first.digest, /^[0-9a-f]{64}$/);
	const change = await parseJquantsBackfillCalendarCsv(
		encode('Date,HolDiv\n' + rows.replace('2024-11-02,3', '2024-11-02,0')),
		range
	);
	assert.deepEqual(first.sessions, change.sessions);
	assert.notEqual(first.digest, change.digest);
});

test('rejects missing holidays, duplicates, invalid calendar data and an oversized file', async () => {
	for (const [input, code] of [
		['Date,HolDiv\n' + rows.replace('2024-11-03,0\n', ''), 'calendar_gap'],
		['Date,HolDiv\n' + rows + '2024-11-03,0\n', 'invalid_calendar_row'],
		['Date,HolDiv\n' + rows.replace('2024-11-02,3', '2024-11-02,4'), 'invalid_calendar_row'],
		['Date,HolDiv\n' + rows.replace('2024-11-02,3', '2024-02-31,3'), 'invalid_calendar_row'],
		['Date,HolDiv,Other\n' + rows, 'invalid_calendar_header'],
		['Date,HolDiv\n2024-11-02,"3', 'invalid_calendar_row']
	]) {
		await assert.rejects(parseJquantsBackfillCalendarCsv(encode(input), range), { code });
	}
	await assert.rejects(parseJquantsBackfillCalendarCsv(Uint8Array.of(0xff), range), {
		code: 'invalid_calendar_utf8'
	});
	await assert.rejects(
		parseJquantsBackfillCalendarCsv(
			new Uint8Array(JQUANTS_BACKFILL_CALENDAR_LIMITS.fileBytes + 1),
			range
		),
		{ status: 413, code: 'calendar_too_large' }
	);
});

test('resolves Free bounds in JST, reserves the latest ready date, and clamps leap-day anniversaries', () => {
	const now = Date.parse('2026-12-06T15:00:00Z');
	assert.deepEqual(
		jquantsBackfillEligibleRange({ profile: 'free', now, latestReady: '2026-12-04' }),
		{
			from: '2024-09-14',
			to: '2026-09-14'
		}
	);
	assert.deepEqual(
		jquantsBackfillEligibleRange({ profile: 'light', now, latestReady: '2026-12-04' }),
		{
			from: '2021-12-07',
			to: '2026-12-03'
		}
	);
	assert.deepEqual(
		jquantsBackfillEligibleRange({
			profile: 'light',
			now: Date.parse('2024-02-28T15:00:00Z'),
			latestReady: '2024-02-28'
		}),
		{ from: '2019-02-28', to: '2024-02-27' }
	);
	assert.deepEqual(
		jquantsBackfillEligibleRange({
			profile: 'free',
			now: Date.parse('2024-05-23T00:00:00Z'),
			latestReady: '2024-05-22'
		}),
		{ from: '2022-02-28', to: '2024-02-29' }
	);
	assert.deepEqual(
		validateJquantsBackfillRange({
			profile: 'free',
			now,
			latestReady: '2026-12-04',
			from: '2024-09-14',
			to: '2026-09-14'
		}),
		{ from: '2024-09-14', to: '2026-09-14' }
	);
	assert.throws(
		() =>
			validateJquantsBackfillRange({
				profile: 'free',
				now,
				latestReady: '2026-12-04',
				from: '2026-09-14',
				to: '2026-09-15'
			}),
		{ code: 'backfill_range_outside_entitlement' }
	);
	assert.throws(
		() =>
			validateJquantsBackfillRange({
				profile: 'light',
				now,
				latestReady: '2026-12-04',
				from: '2026-12-04',
				to: '2026-12-04'
			}),
		{ code: 'backfill_range_outside_entitlement' }
	);
});
