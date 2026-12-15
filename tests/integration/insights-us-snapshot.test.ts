import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateInsights, summarizeInsights } from '@trendivis/core';
import {
	buildUsInsightsSnapshot,
	UsInsightsImportError
} from '../../apps/web/src/lib/server/insights/us-snapshot.ts';

const session = '2026-11-27';
const beforeClose = '2026-11-27T17:59:59Z';
const cutoff = '2026-11-27T18:30:00Z';
const now = Date.parse('2026-11-28T00:00:00Z');

function archive() {
	const common = { currency: 'USD', product: 'common_stock', venue: 'NYSE' };
	return {
		version: 1,
		session,
		historyFrom: '2026-11-25',
		cutoff,
		listings: [
			{ ...common, securityId: 'stock-a', symbol: 'AAA', name: 'Example A' },
			{ ...common, securityId: 'stock-b', symbol: 'BBB', name: 'Example B', venue: 'Nasdaq' },
			{ ...common, securityId: 'stock-c', symbol: 'CCC', name: 'Example C' },
			{ ...common, securityId: 'etf', symbol: 'FUND', name: 'Example fund', product: 'etf' },
			{ ...common, securityId: 'otc', symbol: 'OTC', name: 'Example OTC', venue: 'OTC' },
			{ ...common, securityId: 'cad', symbol: 'CAD', name: 'Example CAD', currency: 'CAD' }
		],
		prices: [
			{
				securityId: 'stock-a',
				bars: [
					['2026-11-25', 480, 300],
					[session, 120, 400]
				],
				splitsFrom: '2026-11-25',
				splits: [{ session, priceFactor: 0.25 }]
			},
			{ securityId: 'stock-b', bars: [['2026-11-25', 120, 300]] },
			{ securityId: 'stock-c', bars: [[session, 30, 0]] }
		],
		fx: { date: session, observedAt: cutoff, pair: 'USDJPY', rate: 150, revisionId: 'fx-a' }
	};
}

test('US archive uses the local trading day and scopes summaries to the supplied roster', async () => {
	const input = archive();
	const snapshot = await buildUsInsightsSnapshot(input, now);
	assert.equal(snapshot.market, 'US');
	assert.equal(snapshot.scope, 'imported');
	assert.deepEqual(
		snapshot.companies.map(({ id }) => id),
		['us:stock-a', 'us:stock-b', 'us:stock-c']
	);
	const [traded, priorOnly, noVolume] = snapshot.companies;
	assert.deepEqual(traded.chart, [
		{ date: '2026-11-25', close: 120 },
		{ date: session, close: 120 }
	]);
	assert.equal(priorOnly.close, null);
	assert.equal(noVolume.close, null);
	const result = evaluateInsights(snapshot, traded, { goals: ['B', 'D', 'T'], budgetYen: 18_000 });
	assert.equal(result.change, 0);
	assert.equal(result.costYen, 18_000);
	assert.deepEqual(
		result.checks.map(({ state }) => state),
		['match', 'unknown', 'unknown']
	);
	assert.equal(summarizeInsights(snapshot).breadth, 'insufficient');
	const repeated = await buildUsInsightsSnapshot(
		{ ...input, listings: [...input.listings].reverse() },
		now
	);
	assert.equal(repeated.id, snapshot.id);
});

test('US archive rejects pre-close, duplicate, and out-of-calendar captures', async () => {
	await assert.rejects(
		buildUsInsightsSnapshot({ ...archive(), cutoff: beforeClose }, now),
		UsInsightsImportError
	);
	const holiday = { ...archive(), session: '2026-11-26' };
	await assert.rejects(buildUsInsightsSnapshot(holiday, now), UsInsightsImportError);
	const duplicate = archive();
	duplicate.prices[0].bars.push([session, 120, 1]);
	await assert.rejects(buildUsInsightsSnapshot(duplicate, now), UsInsightsImportError);
});

test('US archive withholds unverified historical prices and FX without losing the native close', async () => {
	const input = archive();
	delete input.prices[0].splits;
	delete input.prices[0].splitsFrom;
	input.fx.observedAt = '2026-11-27T19:00:00Z';
	const snapshot = await buildUsInsightsSnapshot(input, now);
	const [stock] = snapshot.companies;
	assert.equal(stock.close, 120);
	assert.equal(stock.previousAdjustedClose, null);
	assert.equal(snapshot.fx, null);
	assert.equal(
		evaluateInsights(snapshot, stock, { goals: ['B'], budgetUsd: 120 }).checks[0].state,
		'match'
	);
});

test('market status follows DST, early closes and independent closures', async () => {
	const { insightsMarketStatus } =
		await import('../../apps/web/src/lib/server/insights/market-status.ts');
	const early = Date.parse('2026-11-27T18:10:00Z');
	assert.deepEqual(insightsMarketStatus('US', '2026-11-25', early), {
		sessionState: 'waiting',
		expectedSession: '2026-11-25'
	});
	const due = Date.parse('2026-11-27T18:30:00Z');
	assert.equal(insightsMarketStatus('US', '2026-11-25', due).sessionState, 'delayed');
	const thanksgiving = Date.parse('2026-11-26T17:00:00Z');
	assert.equal(insightsMarketStatus('US', '2026-11-25', thanksgiving).sessionState, 'closed');
	assert.equal(
		insightsMarketStatus('JP', '2026-11-25', thanksgiving).expectedSession,
		'2026-11-26'
	);
	assert.equal(
		insightsMarketStatus('US', '2026-07-07', Date.parse('2026-07-08T20:30:00Z')).expectedSession,
		'2026-07-08'
	);
	assert.equal(
		insightsMarketStatus('US', '2026-12-10', Date.parse('2026-12-11T20:30:00Z')).sessionState,
		'trading'
	);
});
