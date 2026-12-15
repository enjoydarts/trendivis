import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyScreenMetrics } from './daily-screen-metrics.ts';

test('daily screen indicators use the specified lookback windows and retain missingness', () => {
	const chart = Array.from({ length: 30 }, (_, index) => ({
		date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
		close: 100 + index
	}));
	const volumes = Array.from({ length: 30 }, (_, index) => (index === 29 ? 200 : 100));
	const metrics = dailyScreenMetrics(chart, volumes, 0.01, 128);
	assert.ok(Math.abs((metrics.return5d ?? 0) - (129 / 124 - 1)) < 1e-12);
	assert.ok(Math.abs((metrics.sma25Change5d ?? 0) - (117 / 112 - 1)) < 1e-12);
	assert.equal(metrics.volumeRatio20, 2);
	assert.equal(metrics.trendCross5x25, 'none');
	assert.ok(metrics.volatility20 != null && metrics.volatility20 > 0);
	assert.equal(dailyScreenMetrics(chart.slice(0, 4), volumes.slice(0, 4), 0, 128).return5d, null);
	assert.equal(dailyScreenMetrics(chart, [], 0, 128).volumeRatio20, null);
});

test('trend changes use actual SMA5/SMA25 crosses in the latest five sessions', () => {
	const makeSeries = (finalClose: number) => {
		const chart = Array.from({ length: 30 }, (_, index) => ({
			date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
			close: index === 29 ? finalClose : 100
		}));
		return dailyScreenMetrics(
			chart,
			Array.from({ length: 30 }, () => 100),
			0,
			100
		);
	};
	assert.equal(makeSeries(120).trendCross5x25, 'up');
	assert.equal(makeSeries(80).trendCross5x25, 'down');
});
