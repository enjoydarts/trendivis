import assert from 'node:assert/strict';
import test from 'node:test';
import { logoDevDomain, logoDevImageUrl, logoDevTicker } from './company-logo.ts';

test('uses Logo.dev ticker lookup for US and exchange-qualified JP issues', () => {
	assert.equal(logoDevTicker('US', 'brk.b'), 'BRK.B');
	assert.equal(logoDevTicker('JP', '72030'), '7203.T');
	assert.equal(logoDevTicker('JP', '130A0'), '130A.T');
	assert.equal(logoDevTicker('JP', '9432'), '9432.T');
});

test('normalizes verified hostnames and rejects URL credentials', () => {
	assert.equal(logoDevDomain('https://www.sony.com/company'), 'sony.com');
	assert.equal(logoDevDomain('login:secret@example.com'), null);
	assert.equal(logoDevDomain(''), null);
});

test('prefers a verified domain and only accepts Logo.dev publishable keys', () => {
	assert.equal(
		logoDevImageUrl({
			market: 'JP',
			ticker: '67580',
			domain: 'sony.com',
			token: 'pk_live_example'
		}),
		'https://img.logo.dev/sony.com?size=48&format=png&fallback=404&token=pk_live_example'
	);
	assert.equal(
		logoDevImageUrl({ market: 'US', ticker: 'AAPL', token: 'pk_live_example', size: 64 }),
		'https://img.logo.dev/ticker/AAPL?size=64&format=png&fallback=404&token=pk_live_example'
	);
	assert.equal(logoDevImageUrl({ market: 'US', ticker: 'AAPL', token: 'sk_secret' }), null);
	assert.equal(logoDevImageUrl({ market: 'US', ticker: 'AAPL' }), null);
});
