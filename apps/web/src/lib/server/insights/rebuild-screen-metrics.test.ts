import assert from 'node:assert/strict';
import test from 'node:test';
import type { InsightsCompany } from '@trendivis/contracts';
import { rebuiltCompanyMetrics } from './rebuild-screen-metrics.ts';

const sessions = Array.from(
	{ length: 30 },
	(_, index) => `2026-11-${String(index + 1).padStart(2, '0')}`
);
const session = sessions.at(-1)!;
const close = 120;
const company = {
	close,
	chart: sessions.map((date) => ({ date, close }))
} as InsightsCompany;
const archive = {
	high52Week: 125,
	latestClose: close,
	recentVolumes: sessions.map(() => 150),
	recentCloses: sessions.map(() => close)
};

test('rebuilds missing metrics from aligned saved observations', () => {
	assert.deepEqual(rebuiltCompanyMetrics(company, session, sessions, 0.02, archive), {
		previousAdjustedClose: close,
		average25: close,
		priorAverage25: close,
		averageVolume5: 150,
		priorAverageVolume25: 150,
		volumeRatio20: 1,
		return5d: 0,
		sma25Change5d: 0,
		trendCross5x25: 'none',
		volatility20: 0,
		trendChanged: 'none',
		benchmarkRelativeChange: -0.02,
		high52Week: 125
	});
});

test('later archived observations can fill a short publication on a matching price basis', () => {
	const short = { ...company, chart: company.chart.slice(-2) };
	assert.equal(rebuiltCompanyMetrics(short, session, sessions, 0.02, archive).average25, close);
	const conflicting = { ...short, chart: [{ date: sessions.at(-2)!, close: close - 1 }] };
	assert.equal(
		rebuiltCompanyMetrics(conflicting, session, sessions, 0.02, archive).high52Week,
		undefined
	);
});

test('a missing session stays missing, and archive prices must match the original snapshot', () => {
	const gap = { ...company, chart: company.chart.filter((_, index) => index !== 28) };
	assert.deepEqual(
		rebuiltCompanyMetrics(gap, session, sessions, 0.02, { ...archive, latestClose: close + 1 }),
		{}
	);
});
