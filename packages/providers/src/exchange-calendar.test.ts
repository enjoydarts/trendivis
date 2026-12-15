import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeCalendarCoverage, exchangeSessions } from './exchange-calendar.ts';

test('US holiday weeks use the exchange schedule for weekly boundaries', () => {
	assert.deepEqual(exchangeSessions('US', '2025-07-03', '2025-07-04'), [
		{
			date: '2025-07-03',
			opensAt: '2025-07-03T13:30:00.000Z',
			closesAt: '2025-07-03T17:00:00.000Z',
			weekStart: false,
			weekEnd: true,
			monthStart: false,
			monthEnd: false
		}
	]);
	assert.deepEqual(exchangeSessions('US', '2025-01-09', '2025-01-09'), []);
	assert.equal(
		exchangeSessions('US', '2026-11-27', '2026-11-27')?.[0]?.closesAt,
		'2026-11-27T18:00:00.000Z'
	);
	assert.equal(
		exchangeSessions('US', '2027-07-02', '2027-07-02')?.[0]?.closesAt,
		'2027-07-02T20:00:00.000Z'
	);
});

test('New York sessions reflect daylight saving time', () => {
	assert.deepEqual(
		exchangeSessions('US', '2025-03-07', '2025-03-10')?.map(({ opensAt, closesAt }) => [
			opensAt,
			closesAt
		]),
		[
			['2025-03-07T14:30:00.000Z', '2025-03-07T21:00:00.000Z'],
			['2025-03-10T13:30:00.000Z', '2025-03-10T20:00:00.000Z']
		]
	);
});

test('JPX cash sessions honor Citizen’s Holiday and close at 15:30 JST', () => {
	assert.deepEqual(exchangeSessions('JP', '2026-09-19', '2026-09-24'), [
		{
			date: '2026-09-24',
			opensAt: '2026-09-24T00:00:00.000Z',
			closesAt: '2026-09-24T06:30:00.000Z',
			weekStart: true,
			weekEnd: false,
			monthStart: false,
			monthEnd: false
		}
	]);
});

test('weekly boundaries use exchange days across New Year', () => {
	assert.equal(exchangeSessions('US', '2025-01-02', '2025-01-02')?.[0]?.weekStart, false);
	assert.equal(exchangeSessions('US', '2027-12-31', '2027-12-31')?.[0]?.weekEnd, true);
	assert.deepEqual(
		exchangeSessions('JP', '2025-12-30', '2026-01-06')?.map(({ date, weekStart, weekEnd }) => [
			date,
			weekStart,
			weekEnd
		]),
		[
			['2025-12-30', false, true],
			['2026-01-05', true, false],
			['2026-01-06', false, false]
		]
	);
});

test('monthly boundaries include the last JPX session before the year-end closure', () => {
	assert.deepEqual(
		exchangeSessions('JP', '2025-12-30', '2026-01-05')?.map(({ date, monthStart, monthEnd }) => [
			date,
			monthStart,
			monthEnd
		]),
		[
			['2025-12-30', false, true],
			['2026-01-05', true, false]
		]
	);
});

test('unknown or invalid ranges cannot be mistaken for covered holidays', () => {
	assert.deepEqual(exchangeCalendarCoverage('US'), { from: '2025-01-01', to: '2027-12-31' });
	assert.equal(exchangeSessions('US', '2024-12-30', '2025-01-02'), null);
	assert.equal(exchangeSessions('JP', '2027-12-30', '2028-01-01'), null);
	assert.equal(exchangeSessions('JP', '2026-02-30', '2026-03-02'), null);
	assert.equal(exchangeSessions('JP', '2026-03-02', '2026-03-01'), null);
});

test('explicit yearly calendars extend coverage and control holidays and early closes', () => {
	const years = {
		US: [
			{ year: 2027, holidays: [], earlyCloses: {} },
			{ year: 2028, holidays: ['2028-01-03'], earlyCloses: { '2028-11-24': '13:00' } }
		],
		JP: [{ year: 2028, holidays: ['2028-01-03'], earlyCloses: { '2028-12-29': '12:30' } }]
	} as const;
	assert.deepEqual(exchangeCalendarCoverage('US', years), {
		from: '2025-01-01',
		to: '2028-12-31'
	});
	assert.equal(exchangeSessions('US', '2028-01-03', '2028-01-04', years)?.length, 1);
	assert.equal(exchangeSessions('US', '2028-01-04', '2028-01-04', years)?.[0]?.weekStart, true);
	assert.equal(
		exchangeSessions('US', '2028-11-24', '2028-11-24', years)?.[0]?.closesAt,
		'2028-11-24T18:00:00.000Z'
	);
	assert.equal(
		exchangeSessions('US', '2027-11-26', '2027-11-26', years)?.[0]?.closesAt,
		'2027-11-26T21:00:00.000Z'
	);
	assert.equal(
		exchangeSessions('JP', '2028-12-29', '2028-12-29', years)?.[0]?.closesAt,
		'2028-12-29T03:30:00.000Z'
	);
	assert.equal(exchangeSessions('US', '2027-12-24', '2027-12-24', years)?.length, 1);
});

test('calendar years after a missing year do not create gap coverage', () => {
	const years = {
		US: [
			{ year: 2028, holidays: [], earlyCloses: {} },
			{ year: 2030, holidays: [], earlyCloses: {} }
		]
	} as const;
	assert.deepEqual(exchangeCalendarCoverage('US', years), {
		from: '2025-01-01',
		to: '2028-12-31'
	});
	assert.equal(exchangeSessions('US', '2029-01-02', '2029-01-02', years), null);
});
