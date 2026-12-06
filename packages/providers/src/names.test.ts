import assert from 'node:assert/strict';
import test from 'node:test';
import { createJpFixtureProvider, createUsFixtureProvider } from './index.ts';
import { instrumentName } from './names.ts';

test('selects the requested language for Japanese instruments', async () => {
	const { items } = await createJpFixtureProvider().instruments();
	for (const instrument of items) {
		assert.match(instrumentName(instrument, 'ja'), /[ぁ-んァ-ヶ一-龯]/);
		assert.equal(instrumentName(instrument, 'en'), instrument.name);
	}
});

test('uses English names for US instruments in both interface languages', async () => {
	const { items } = await createUsFixtureProvider().instruments();
	for (const instrument of items) {
		assert.equal(instrumentName(instrument, 'ja'), instrument.name);
		assert.equal(instrumentName(instrument, 'en'), instrument.name);
		assert.equal(instrument.localizedNames?.ja, undefined);
	}
});

test('localizes metadata already saved by older fixture runs', () => {
	assert.equal(
		instrumentName(
			{ market: 'JP', provider: 'jquants-fixture', symbol: '706A', name: 'Kogane Instruments' },
			'ja'
		),
		'光金計器'
	);
	assert.equal(
		instrumentName(
			{ market: 'JP', provider: 'not-a-fixture', symbol: '706A', name: 'Unrelated company' },
			'ja'
		),
		'Unrelated company'
	);
});

test('uses localized names supplied with the instrument when available', () => {
	const instrument = {
		market: 'JP',
		provider: 'source',
		symbol: '0000',
		name: 'Original spelling',
		localizedNames: { en: 'English Name', ja: '日本語の社名' }
	} as const;
	assert.equal(instrumentName(instrument, 'en'), 'English Name');
	assert.equal(instrumentName(instrument, 'ja'), '日本語の社名');
});

test('uses the English name even if archived US metadata includes a Japanese alias', () => {
	const instrument = {
		market: 'US',
		provider: 'eodhd-fixture',
		symbol: 'AXM',
		name: 'Original spelling',
		localizedNames: { en: 'Axiom Materials', ja: 'アクシオム素材' }
	} as const;
	assert.equal(instrumentName(instrument, 'ja'), 'Axiom Materials');
	assert.equal(instrumentName(instrument, 'en'), 'Axiom Materials');
});
