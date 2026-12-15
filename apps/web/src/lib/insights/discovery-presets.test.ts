import assert from 'node:assert/strict';
import test from 'node:test';
import type { InsightsCompany } from '@trendivis/contracts';
import {
	discoveryChange,
	discoveryFiveDayChange,
	discoveryReason,
	filterDiscoveryCompanies
} from './discovery-presets.ts';

function company(overrides: Partial<InsightsCompany> = {}): InsightsCompany {
	return {
		id: 'eodhd:AAPL.US',
		code: 'AAPL',
		name: 'Apple',
		venue: 'Nasdaq',
		sector: null,
		sectorName: null,
		close: 110,
		previousAdjustedClose: 100,
		dividendPerShare: null,
		revenue: null,
		previousRevenue: null,
		operatingProfit: null,
		previousOperatingProfit: null,
		equityRatio: null,
		peerEquity: null,
		per: null,
		peerPer: null,
		average25: 105,
		priorAverage25: 100,
		chart: [],
		...overrides
	};
}

test('daily change needs an actual positive previous adjusted close', () => {
	assert.ok(Math.abs((discoveryChange(company()) ?? 0) - 0.1) < 1e-12);
	assert.equal(discoveryChange(company({ previousAdjustedClose: null })), null);
	assert.equal(discoveryChange(company({ previousAdjustedClose: 0 })), null);
});

test('preset reasons require available values and explain the observed values', () => {
	assert.match(discoveryReason(company(), 'uptrend') ?? '', /25日平均/);
	const fiveDayChart = Array.from({ length: 6 }, (_, index) => ({
		date: `2026-01-0${index + 1}`,
		close: [100, 99, 98, 97, 96, 95][index]!
	}));
	assert.match(
		discoveryReason(company({ chart: fiveDayChart }), 'drop') ?? '',
		/5日騰落率 -5\.00%/
	);
	assert.equal(discoveryReason(company(), 'momentum'), null);
	assert.equal(discoveryReason(company({ priorAverage25: null }), 'uptrend'), null);
	assert.equal(discoveryReason(company({ previousAdjustedClose: null }), 'drop'), null);
	assert.ok(
		Math.abs((discoveryFiveDayChange(company({ chart: fiveDayChart })) ?? 0) + 0.05) < 1e-12
	);
});

test('filter returns only qualifying companies in daily-change order', () => {
	const rows = filterDiscoveryCompanies(
		[
			company({ id: 'slow', return5d: -0.05 }),
			company({ id: 'fast', return5d: -0.1 }),
			company({ id: 'missing', return5d: null })
		],
		'drop'
	);
	assert.deepEqual(
		rows.map(({ company: row }) => row.id),
		['fast', 'slow']
	);
	assert.match(rows[0].reason, /-10\.00%/);
});

test('new presets explain saved volume, volatility, trend, and benchmark evidence', () => {
	const row = company({
		volumeRatio20: 2,
		priorAverageVolume25: 100,
		volatility20: 0.2,
		trendCross5x25: 'up'
	});
	assert.match(discoveryReason(row, 'volume') ?? '', /2\.00倍/);
	assert.match(
		discoveryReason(row, 'lowVolatility', { lowVolatilityThreshold: 0.2 }) ?? '',
		/20\.00%/
	);
	assert.match(discoveryReason(row, 'trendChange') ?? '', /上抜け/);
	assert.equal(discoveryReason(row, 'benchmark'), null);
	assert.equal(discoveryReason(company(), 'volume'), null);
	assert.equal(discoveryReason(company({ trendCross5x25: 'none' }), 'trendChange'), null);
	assert.equal(discoveryReason(row, 'lowVolatility'), null);
	assert.deepEqual(
		filterDiscoveryCompanies(
			[
				company({ id: 'quiet', volatility20: 0.1 }),
				company({ id: 'mid', volatility20: 0.2 }),
				company({ id: 'loud', volatility20: 0.8 }),
				company({ id: 'unknown', volatility20: null })
			],
			'lowVolatility'
		).map(({ company: item }) => item.id),
		['quiet']
	);
});

test('unsupported MACD, OHLC 52-week high, and 20-day benchmark presets never infer from proxies', () => {
	assert.equal(discoveryReason(company({ close: 97, high52Week: 100 }), 'nearHigh52Week'), null);
	assert.equal(discoveryReason(company({ benchmarkRelativeChange: 0.2 }), 'benchmark'), null);
	assert.equal(discoveryReason(company({ close: 120, average25: 100 }), 'momentum'), null);
});
