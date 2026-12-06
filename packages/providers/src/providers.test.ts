import assert from 'node:assert/strict';
import test from 'node:test';
import {
	collectDailyBatch,
	createCsvFixtureProvider,
	createJpFixtureProvider,
	createUsFixtureProvider,
	FIXTURE_CUTOFF,
	fixtureCalendar,
	parseFixtureCsv
} from './index.ts';

const header = 'symbol,date,open,high,low,close,volume,adjusted_close';
const row = 'AXM,2025-01-02,10,12,9,11,,';
const metadata = { basis: 'raw', revision: 'test-1' } as const;
const instrument = (await createUsMetadata())[0];

async function createUsMetadata() {
	return (await createUsFixtureProvider().instruments()).items;
}

test('fixture calendars have different holidays and handle New York DST', () => {
	const us = fixtureCalendar('US');
	const jp = fixtureCalendar('JP');
	assert.equal(
		us.find((session) => session.date === '2025-01-02')?.closesAt,
		'2025-01-02T21:00:00.000Z'
	);
	assert.equal(
		us.find((session) => session.date === '2025-03-10')?.closesAt,
		'2025-03-10T20:00:00.000Z'
	);
	assert.ok(jp.some((session) => session.date === '2025-07-04'));
	assert.ok(!us.some((session) => session.date === '2025-07-04'));
	assert.ok(!jp.some((session) => session.date === '2025-01-02'));
});

test('CSV applies only scheduled local close and preserves optional fields as null', async () => {
	const input = [header, row].join('\r\n');
	const provider = createCsvFixtureProvider(input, [instrument], fixtureCalendar('US'), metadata);
	const [bar] = await provider.bars(instrument, '2025-01-02', '2025-01-02');
	assert.equal(bar.open, 10);
	assert.equal(bar.close, 11);
	assert.equal(bar.volume, null);
	assert.equal(bar.adjustedClose, null);
	assert.equal(bar.availableAt, '2025-01-02T21:00:00.000Z');
});

test('CSV rejects reverse order, repeated days, invalid calendar, OHLC and volume', () => {
	for (const lines of [
		[row, row],
		['AXM,2025-01-03,10,12,9,11,,', row],
		['AXM,2025-02-30,10,12,9,11,,'],
		['AXM,2025-01-02,10,8,9,11,,'],
		['AXM,2025-01-02,10,12,9,NaN,,'],
		['AXM,2025-01-02,10,12,9,11,-1,'],
		['AXM,2025-01-02,10,12,9,11,0,0']
	]) {
		assert.throws(() =>
			parseFixtureCsv([header, ...lines].join('\n'), [instrument], fixtureCalendar('US'), metadata)
		);
	}
});

test('US fixtures have reproducible history and JP returns all pages and an alphanumeric code', async () => {
	const us = createUsFixtureProvider();
	const [first] = (await us.instruments()).items;
	const bars = await us.bars(first, '2025-01-01', FIXTURE_CUTOFF.US.date);
	assert.ok(bars.length >= 200);
	assert.deepEqual(
		bars,
		await createUsFixtureProvider().bars(first, '2025-01-01', FIXTURE_CUTOFF.US.date)
	);
	const jp = createJpFixtureProvider();
	const day = await collectDailyBatch(jp, FIXTURE_CUTOFF.JP.date);
	assert.ok(day.pages > 1);
	assert.ok(day.items.some(({ instrument }) => /^\d{3}[A-Z]$/.test(instrument.symbol)));
	assert.ok(day.items.every(({ bar }) => bar.session === FIXTURE_CUTOFF.JP.date));
	assert.equal(new Set(day.items.map(({ instrument }) => instrument.id)).size, day.items.length);
	assert.deepEqual((await collectDailyBatch(jp, '2025-01-02')).items, []);
	await assert.rejects(() => jp.dailyBatch('2025-01-03', 'unrecognized'));
});

test('JP rejects a repeated cursor, duplicate symbol and failed later page', async () => {
	const jp = createJpFixtureProvider();
	const session = FIXTURE_CUTOFF.JP.date;
	const [item] = (await jp.dailyBatch(session)).items;
	await assert.rejects(
		() =>
			collectDailyBatch(
				{
					...jp,
					dailyBatch: () => Promise.resolve({ items: [], cursor: 'same' })
				},
				session
			),
		/cursor/
	);
	await assert.rejects(
		() =>
			collectDailyBatch(
				{
					...jp,
					dailyBatch: (_session, cursor) =>
						Promise.resolve({ items: [item], cursor: cursor ? undefined : 'again' })
				},
				session
			),
		/duplicate/i
	);
	await assert.rejects(
		() =>
			collectDailyBatch(
				{
					...jp,
					dailyBatch: (_session, cursor) =>
						cursor
							? Promise.reject(new Error('fixture page failed'))
							: Promise.resolve({ items: [item], cursor: 'next' })
				},
				session
			),
		/fixture page failed/
	);
});
