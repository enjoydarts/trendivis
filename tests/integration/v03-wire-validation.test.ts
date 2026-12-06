import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureSnapshot } from '@trendivis/contracts';
import {
	loadAnalysisFixture,
	OFFLINE_FEATURE_VERSION
} from '../../apps/web/src/lib/server/v03/fixture.ts';
import { acceptFeatures } from '../../apps/web/src/lib/server/v03/workspace.ts';

const registry = [
	'sma_5',
	'sma_20',
	'sma_25',
	'sma_50',
	'sma_75',
	'sma_200',
	'ema_12',
	'ema_26',
	'ema_50',
	'rsi_14',
	'macd_line',
	'macd_signal',
	'macd_hist',
	'adx_14',
	'di_plus_14',
	'di_minus_14',
	'supertrend',
	'stoch_k',
	'stoch_d',
	'bb_upper',
	'bb_mid',
	'bb_lower',
	'bb_width',
	'atr_14',
	'atr_pct',
	'obv',
	'mfi_14',
	'rvol_20',
	'donchian_high_20',
	'donchian_low_20',
	'donchian_high_55',
	'donchian_low_55',
	'high_252',
	'low_252',
	'roc_5',
	'roc_20',
	'roc_60',
	'return_20_pct',
	'return_60_pct',
	'relative_strength_20',
	'relative_strength_60',
	'max_drawdown_60',
	'max_drawdown_252'
];
const original = await loadAnalysisFixture('JP');
const history = original.histories[0];
const fixture = { ...original, histories: [{ ...history, bars: [history.bars[0]] }] };
const bar = history.bars[0];
const id = history.instrument.id;

function snapshot(): FeatureSnapshot {
	return {
		instrument_id: id,
		market: 'JP',
		session: bar.session,
		available_at: bar.availableAt,
		feature_version: OFFLINE_FEATURE_VERSION,
		input_revision: `sha256:${'0'.repeat(64)}`,
		price_basis: 'raw',
		features: Object.fromEntries(registry.map((key) => [key, key === 'rvol_20' ? null : 1])),
		validity: Object.fromEntries(registry.map((key) => [key, key !== 'rvol_20'])),
		unavailable_reasons: { rvol_20: 'window_unavailable' },
		quality_flags: []
	};
}

function accepted(row: unknown) {
	return acceptFeatures(fixture, { [id]: [row] }, {});
}

function assertRejected(row: unknown) {
	assert.deepEqual(accepted(row), {
		histories: {},
		failures: { [id]: 'invalid_or_missing_features' }
	});
}

test('accepts the complete versioned worker feature registry with explicit null reason and mask', () => {
	assert.equal(registry.length, 43);
	const row = snapshot();
	assert.deepEqual(accepted(row), { histories: { [id]: [row] }, failures: {} });
});

test('rejects empty or partial worker feature maps and unknown feature keys', () => {
	const row = snapshot();
	assertRejected({ ...row, features: {}, validity: {}, unavailable_reasons: {} });
	assertRejected({ ...row, features: [], validity: [], unavailable_reasons: [] });
	delete row.features.sma_25;
	assertRejected(row);
	delete row.validity.sma_25;
	assertRejected({
		...row,
		features: { ...row.features, unrecognized: 1 },
		validity: { ...row.validity, unrecognized: true }
	});
});

test('requires a complete boolean validity map and reasons for exactly the unavailable features', () => {
	const row = snapshot();
	assertRejected({ ...row, validity: { ...row.validity, rvol_20: true } });
	assertRejected({ ...row, validity: { ...row.validity, unrecognized: false } });
	assertRejected({
		...row,
		unavailable_reasons: { ...row.unavailable_reasons, sma_25: 'extra_reason' }
	});
	assertRejected({ ...row, unavailable_reasons: { rvol_20: '' } });
	assertRejected({ ...row, unavailable_reasons: {} });
	assertRejected({ ...row, features: { ...row.features, sma_25: NaN } });
	assertRejected({ ...row, features: { ...row.features, sma_25: '1' } });
});
