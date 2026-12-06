import assert from 'node:assert/strict';
import test from 'node:test';
import { createJpFixtureProvider, createUsFixtureProvider } from './index.ts';
import { instrumentName } from './names.ts';

test('selects the requested language for both markets while keeping the instrument code', async () => {
	const providers = [createJpFixtureProvider(), createUsFixtureProvider()];
	for (const provider of providers) {
		const { items } = await provider.instruments();
		for (const instrument of items) {
			assert.match(instrumentName(instrument, 'ja'), /[ぁ-んァ-ヶ一-龯]/);
			assert.equal(instrumentName(instrument, 'en'), instrument.name);
			assert.ok(instrument.symbol);
		}
	}
});

test('localizes metadata already saved by older fixture runs', () => {
	assert.equal(
		instrumentName(
			{ provider: 'jquants-fixture', symbol: '706A', name: 'Kogane Instruments' },
			'ja'
		),
		'光金計器'
	);
	assert.equal(
		instrumentName({ provider: 'not-a-fixture', symbol: '706A', name: 'Unrelated company' }, 'ja'),
		'Unrelated company'
	);
});

test('uses localized names supplied with the instrument when available', () => {
	const instrument = {
		provider: 'source',
		symbol: '0000',
		name: 'Original spelling',
		localizedNames: { en: 'English Name', ja: '日本語の社名' }
	};
	assert.equal(instrumentName(instrument, 'en'), 'English Name');
	assert.equal(instrumentName(instrument, 'ja'), '日本語の社名');
});
