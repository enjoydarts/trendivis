import assert from 'node:assert/strict';
import test from 'node:test';
import { analysisSelectionSchema, renderAnalysisSelection } from './analysis-selection.ts';
import { approvedInsights } from './approved-insights.ts';
import { validateAnalysisResult } from './result-validation.ts';

const evidence = {
	close: { value: 1240, chart_key: 'price' },
	sma20: { value: 1200, chart_key: 'sma20' },
	sma20DeviationPct: { value: 3.3 },
	roc5Pct: { value: -2.1 },
	roc20Pct: { value: 4.6 },
	return_20: { value: 4.6 },
	rsi14: { value: 42 },
	macdHistogram: { value: -0.32 },
	adx14: { value: 27 },
	atrPct: { value: 2.5 },
	volatility20dPct: { value: 13 },
	rvol20: { value: 1.6 },
	benchmark_relative_20: { value: -1.2 },
	high52w: { value: 1400, chart_key: 'price' },
	low52w: { value: 850, chart_key: 'price' },
	support: { value: 1100, level_kind: 'support' as const }
};

test('the request only accepts known candidate IDs and the app renders every rich-evidence candidate', () => {
	const candidates = approvedInsights(evidence);
	assert.ok(candidates.length >= 4);
	const schema = analysisSelectionSchema(candidates);
	assert.deepEqual(
		schema.properties.lead.enum,
		candidates.map(({ id }) => id)
	);
	assert.equal(schema.additionalProperties, false);
	for (const candidate of candidates) {
		const result = renderAnalysisSelection(
			{ lead: candidate.id, focus: [], contrast: [], watch: [candidate.id] },
			candidates,
			evidence
		);
		validateAnalysisResult(result, evidence);
		assert.deepEqual(result.headline.evidence_keys, candidate.evidenceKeys);
		assert.equal(result.headline.text, candidate.fact);
		assert.equal(result.support_resistance[0]?.level_key, 'support');
	}
});

test('unknown IDs and extra prose are rejected even if the provider ignores the schema', () => {
	const candidates = approvedInsights(evidence);
	const selection = { lead: candidates[0]?.id, focus: [], contrast: [], watch: [] };
	for (const response of [
		{ ...selection, lead: '株価が１００円なので今すぐ買うべきです。' },
		{ ...selection, watch: ['12％上昇する'] },
		{ ...selection, comment: '今すぐ購入' }
	]) {
		assert.throws(() => renderAnalysisSelection(response, candidates, evidence), {
			code: 'validation_schema'
		});
	}
});

test('market reports use available close aggregates without assigning stock indicator states', () => {
	const marketEvidence = {
		universe_count: { value: 200 },
		comparable_count: { value: 180 },
		missing_count: { value: 20 },
		advancers: { value: 80 },
		decliners: { value: 80 },
		unchanged: { value: 20 },
		advance_share: { value: (80 / 180) * 100 },
		equal_weight_daily: { value: 0.45 },
		median_daily_change: { value: -0.1 },
		sector_minus_market: { value: 0.2 }
	};
	const candidates = approvedInsights(marketEvidence);
	assert.deepEqual(
		candidates.map(({ id }) => id),
		[
			'market-breadth',
			'market-equal-weight-daily',
			'market-median-daily',
			'market-comparison-coverage',
			'sector-market-difference'
		]
	);
	const result = renderAnalysisSelection(
		{
			lead: 'market-breadth',
			focus: candidates.map(({ id }) => id),
			contrast: ['market-equal-weight-daily', 'market-median-daily'],
			watch: []
		},
		candidates,
		marketEvidence
	);
	validateAnalysisResult(result, marketEvidence);
	assert.match(result.headline.text, /同数/);
	assert.equal(result.trend.short_term.status, 'unknown');
	assert.equal(result.conflicting_signals.length, 1);
	assert.deepEqual(approvedInsights({ comparable_count: { value: 0 } })[0]?.id, 'available-data');
});
