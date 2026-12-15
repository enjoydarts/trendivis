import assert from 'node:assert/strict';
import test from 'node:test';
import {
	calculateCloseOnlyIndicators,
	calculatePriceAnalysisV1Metrics,
	latestPriceIndicators,
	priceAnalysisRange,
	readStoredPriceAnalysis,
	splitAdjustedUsHlcPoints
} from './price-analysis.ts';

test('close-only analysis computes metrics without inventing OHLC', () => {
	const rows = Array.from({ length: 205 }, (_, index) => ({
		session: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
		close: 100 + index,
		volume: 1_000
	}));
	const points = calculateCloseOnlyIndicators(rows);
	assert.equal(points.length, rows.length);
	assert.equal(points.at(-1)?.open, null);
	assert.equal(points.at(-1)?.high, null);
	assert.equal(points.at(-1)?.low, null);
	assert.equal(points.at(-1)?.sma20, 294.5);
	assert.equal(points.at(-1)?.sma50, 279.5);
	assert.equal(points.at(-1)?.sma200, 204.5);
	assert.equal(points.at(-1)?.sma5, 302);
	assert.equal(points.at(-1)?.sma25, 292);
	assert.equal(points.at(-1)?.sma75, 267);
	assert.ok(points.at(-1)?.roc5Pct !== null);
	assert.ok(points.at(-1)?.obv !== null);
	assert.equal(points.at(-1)?.stochasticK14, null);
	assert.equal(points.at(-1)?.plusDi14, null);
	assert.equal(points.at(-1)?.rsi14, 100);
	assert.ok(points.at(-1)?.macd !== null);
	assert.equal(points.at(-1)?.ema12, 298.5);
	assert.equal(points.at(-1)?.atr14, null);
	assert.equal(points.at(-1)?.adx14, null);
	assert.equal(points.at(-1)?.high52w, null);
	assert.ok(Math.abs((points.at(-1)?.return21dPct ?? 0) - (21 / 283) * 100) < 1e-10);
	assert.ok((points.at(-1)?.volatility20dPct ?? 0) > 0);
});

test('known missing exchange sessions reset close-only rolling indicators', () => {
	const calendar = Array.from({ length: 205 }, (_, index) =>
		new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10)
	);
	const rows = calendar.flatMap((session, index) =>
		index === 100 ? [] : [{ session, close: 100 + index, volume: 1_000 }]
	);
	const points = calculateCloseOnlyIndicators(rows, calendar);
	assert.equal(points.length, 204);
	assert.equal(points.find(({ session }) => session === calendar[101])?.sma20, null);
	assert.equal(points.find(({ session }) => session === calendar[101])?.macd, null);
	const indicatorsAfterGap = latestPriceIndicators(points.slice(0, 101));
	assert.deepEqual(indicatorsAfterGap.sma20, { session: calendar[99], value: 189.5 });
	assert.equal(indicatorsAfterGap.sma200, undefined);
	assert.equal(points.at(-1)?.sma20, 294.5);
});

test('close-only long history exposes price, volume, and volatility summaries', () => {
	const rows = Array.from({ length: 253 }, (_, index) => ({
		session: new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10),
		close: 100 + index,
		volume: index === 252 ? 2_000 : 1_000
	}));
	const latest = calculateCloseOnlyIndicators(rows).at(-1)!;
	assert.equal(latest.high52w, null);
	assert.equal(latest.low52w, null);
	assert.equal(latest.rvol20, 2);
	assert.ok(latest.bbUpper! > latest.close);
	assert.equal(latest.atr14, null);
	assert.equal(latest.adx14, null);
	assert.ok(latest.volatility252dPct! > 0);
});

test('v1 OHLC metrics require complete high/low history and confirm swings three sessions later', () => {
	const rows = Array.from({ length: 270 }, (_, index) => {
		const close = 100 + index;
		return {
			session: new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10),
			open: close - 1,
			high: close + (index === 250 ? 20 : 1),
			low: close - 1,
			close,
			volume: 1000
		};
	});
	const metrics = calculatePriceAnalysisV1Metrics(rows);
	assert.ok(Math.abs((metrics[269]?.stochasticK14 ?? 0) - (14 / 15) * 100) < 1e-10);
	assert.ok((metrics[269]?.plusDi14 ?? 0) > 0);
	assert.equal(metrics[269]?.minusDi14, 0);
	assert.equal(metrics[253]?.swingHigh3, rows[250]?.high);
	assert.equal(metrics[253]?.swingHigh3Session, rows[250]?.session);
});

test('analysis range is a bounded inclusive trailing calendar period', () => {
	assert.deepEqual(priceAnalysisRange('2026-12-13', '1m'), {
		from: '2026-11-14',
		to: '2026-12-13'
	});
	assert.deepEqual(priceAnalysisRange('2026-03-31', '1m'), {
		from: '2026-03-01',
		to: '2026-03-31'
	});
	assert.deepEqual(priceAnalysisRange('2026-12-11', '1y', { includeStart: true }), {
		from: '2025-12-11',
		to: '2026-12-11'
	});
	assert.deepEqual(priceAnalysisRange('2024-02-29', '1y', { includeStart: true }), {
		from: '2023-02-28',
		to: '2024-02-29'
	});
});

test('stored analysis rejects a range after its as-of session', async () => {
	await assert.rejects(
		() =>
			readStoredPriceAnalysis({
				db: {} as D1Database,
				bucket: {} as R2Bucket,
				market: 'JP',
				instrumentId: 'jquants:72030',
				session: '2026-12-11',
				period: '1m',
				range: { from: '2026-11-01', to: '2026-12-12' }
			}),
		/after its as-of date/
	);
});

test('uses split-adjusted complete OHLC runs for candle and range indicators', () => {
	const sessions = Array.from({ length: 35 }, (_, index) =>
		new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10)
	);
	const rawBars = sessions.map((session, index) => {
		const close = index < 17 ? 200 : 100;
		return { session, close, volume: 1000, open: close - 1, high: close + 1, low: close - 2 };
	});
	const adjustedCloses = rawBars.map(({ session, close }) => ({
		session,
		close: session < sessions[17]! ? close / 2 : close,
		volume: 1000
	}));
	const closePoints = calculateCloseOnlyIndicators(adjustedCloses, sessions);
	const points = splitAdjustedUsHlcPoints(
		closePoints,
		{
			bars: rawBars,
			splits: [{ session: sessions[17]!, priceFactor: 0.5 }],
			from: sessions[0]!,
			to: sessions.at(-1)!
		},
		sessions.at(-1)!,
		sessions
	);
	assert.equal(points[0]?.open, 99.5);
	assert.equal(points[0]?.high, 100.5);
	assert.equal(points[13]?.atr14, 1.5);
	assert.equal(points.at(-1)?.open, 99);
	assert.ok(points.at(-1)?.adx14 !== null);
});
