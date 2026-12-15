import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAnalysisResult, type AnalysisEvidence } from './result-validation.ts';

const evidence: Record<string, AnalysisEvidence> = {
	close: { value: 100, chart_key: 'price' },
	sma: { value: 98, chart_key: 'sma20' },
	support: { value: 95, chart_key: 'price', level_kind: 'support' },
	nullMetric: { value: null, chart_key: 'rsi14' }
};

function status(status = 'neutral', keys = ['close']) {
	return { status, interpretation: '値動きは一定の範囲にあります。', evidence_keys: keys };
}

function validResult() {
	return {
		headline: { text: '値動きは落ち着いています。', evidence_keys: ['close'] },
		summary: { text: '価格の動きと移動平均線は近い状態です。', evidence_keys: ['close', 'sma'] },
		trend: { short_term: status(), medium_term: status(), long_term: status() },
		momentum: status(),
		trend_strength: status(),
		overheating: status(),
		volatility: status(),
		volume_activity: status(),
		relative_strength: status(),
		observations: [
			{
				indicator: 'SMA20',
				fact: '価格と移動平均線が近い状態です。',
				interpretation: '方向感は強くありません。',
				evidence_keys: ['close', 'sma'],
				education_key: 'sma'
			}
		],
		conflicting_signals: [],
		support_resistance: [
			{
				kind: 'support',
				level_key: 'support',
				interpretation: '過去の値動きから計算された候補です。',
				evidence_keys: ['support']
			}
		],
		changes_since_previous: [],
		watchpoints: [
			{ text: '次の取引日の値動きと指標の変化を確認できます。', evidence_keys: ['close'] }
		],
		limitations: ['テクニカル指標だけでは値動きの理由は分かりません。']
	};
}

test('accepts schema-conforming output grounded in available finite evidence', () => {
	const result = validResult();
	assert.equal(validateAnalysisResult(result, evidence), result);
});

test('accepts unknown status without evidence but requires evidence for known states', () => {
	const result = validResult();
	result.momentum = status('unknown', []);
	assert.equal(validateAnalysisResult(result, evidence), result);
	result.momentum = status('neutral', []);
	assert.throws(() => validateAnalysisResult(result, evidence), /at least one evidence key/);
});

test('rejects schema errors, extra properties, invalid enum values, and unavailable evidence', () => {
	const result = validResult();
	(result as Record<string, unknown>).unexpected = true;
	assert.throws(() => validateAnalysisResult(result, evidence), /additional property/);

	const badState = validResult();
	badState.momentum = status('buy');
	assert.throws(() => validateAnalysisResult(badState, evidence), /allowed enum/);

	const badEvidence = validResult();
	badEvidence.headline.evidence_keys = ['not-in-context'];
	assert.throws(() => validateAnalysisResult(badEvidence, evidence), /unknown evidence key/);

	const nullEvidence = validResult();
	nullEvidence.headline.evidence_keys = ['nullMetric'];
	assert.throws(() => validateAnalysisResult(nullEvidence, evidence), /no finite value/);
});

test('rejects unsupported numeric prose, markup, and investment recommendations', () => {
	for (const text of [
		'RSI14は70を超えています。',
		'株価は１００円です。',
		'12820日線の近くです。',
		'<script>alert(1)</script>',
		'今すぐ買うべきです。',
		'The price will rise'
	]) {
		const result = validResult();
		result.headline.text = text;
		assert.throws(() => validateAnalysisResult(result, evidence));
	}
	const fixedIndicatorName = validResult();
	fixedIndicatorName.headline.text = 'RSI14と２０日移動平均線の状態を確認します。';
	assert.doesNotThrow(() => validateAnalysisResult(fixedIndicatorName, evidence));
});

test('restricts support and resistance levels to matching evidence keys', () => {
	const result = validResult();
	result.support_resistance[0].level_key = 'sma';
	assert.throws(() => validateAnalysisResult(result, evidence), /does not match/);
	result.support_resistance[0].level_key = 'missing';
	assert.throws(
		() => validateAnalysisResult(result, evidence),
		/not an available numeric evidence/
	);
});

test('rejects trend direction contradicted by every signed evidence value it cites', () => {
	const result = validResult();
	const mixedEvidence = {
		...evidence,
		roc5Pct: { value: -3 },
		sma20DeviationPct: { value: -2 },
		roc20Pct: { value: 4 }
	};
	result.trend.short_term = status('bullish', ['roc5Pct', 'sma20DeviationPct']);
	assert.throws(() => validateAnalysisResult(result, mixedEvidence), /direction contradicts/);
	result.trend.short_term = status('mixed', ['roc5Pct', 'roc20Pct']);
	assert.doesNotThrow(() => validateAnalysisResult(result, mixedEvidence));
});
