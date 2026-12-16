import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exchangeSessions } from '@trendivis/providers';
import { demoMarkets } from './demo.ts';
import { renewalHeadline, renewalMetrics } from './renewal-rules.ts';
import { dueSession, evaluateObservation } from './renewal-observations.ts';

const sessions = exchangeSessions('JP', '2026-10-01', '2026-11-30')!
	.map(({ date }) => date)
	.slice(-22);
const closes = [100, 100, 101, ...Array<number>(17).fill(100), 99, 102];
const company = {
	...demoMarkets.JP.companies[0]!,
	chart: sessions.map((date, index) => ({ date, close: closes[index]! })),
	volumeRatio20: 2.4
};

test('the fixed scenario detects SMA20 and RVOL20 once and uses the exact preceding session', () => {
	const result = renewalMetrics(company, sessions, 1);
	assert.deepEqual(
		result.events.map((item) => item.rule),
		['SMA20_UP', 'RVOL20_SPIKE']
	);
	assert.equal(result.events[0]?.previousThreshold, 100);
	assert.equal(result.events[0]?.threshold, 100.1);
	assert.equal(result.events[1]?.current, 2.4);
	assert.ok(Math.abs(result.returnPct! - (102 / 99 - 1) * 100) < 1e-10);
	const missing = renewalMetrics(
		{ ...company, chart: company.chart.filter((_, i) => i !== 20) },
		sessions,
		null
	);
	assert.equal(missing.returnPct, null);
	assert.equal(missing.judged, false);
	assert.equal(missing.events.length, 0);
	assert.equal(
		renewalMetrics(company, sessions, 2).events.some((event) => event.rule === 'RVOL20_SPIKE'),
		false
	);
});

test('market headline follows the 80 percent coverage rule and avoids noisy assertions', () => {
	const counts = {
		market: 'US' as const,
		scope: 'full',
		total: 100,
		compared: 80,
		up: 50,
		flat: 10,
		down: 20,
		indexReturn: -0.8
	};
	assert.match(renewalHeadline(counts), /下落.*上昇が過半数/);
	assert.match(renewalHeadline({ ...counts, compared: 79 }), /一部のみ/);
	assert.match(renewalHeadline({ ...counts, scope: 'imported' }), /取り込み済み/);
});

test('five-day outcome counts all evaluated sessions and leaves middle gaps unknown', () => {
	const dateList = ['0', '1', '2', '3', '4', '5'];
	const points = [102, 103, 104, 103, 99, 98].map((close, index) => ({
		session: dateList[index]!,
		close,
		sma20: 100.1
	}));
	const result = evaluateObservation(points, dateList, 'SMA20_UP');
	assert.equal(result.answer, false);
	assert.equal(result.validDays, 5);
	assert.equal(result.matchingDays, 3);
	assert.ok(Math.abs(result.returnPct! + 3.92156862745) < 1e-9);
	const partial = evaluateObservation(
		points.filter((point) => point.session !== '2'),
		dateList,
		'SMA20_UP'
	);
	assert.equal(partial.validDays, 4);
	assert.equal(partial.matchingDays, 2);
	assert.equal(partial.returnPct, result.returnPct);
});

test('deadlines use the exchange calendar over holidays and shortened sessions', () => {
	assert.equal(dueSession('US', '2026-11-25', 1), '2026-11-27');
	assert.equal(dueSession('JP', '2026-12-11', 5), '2026-12-18');
	assert.equal(dueSession('JP', '2026-12-12', 5), null);
	assert.equal(dueSession('JP', '2027-12-31', 20), null);
});
