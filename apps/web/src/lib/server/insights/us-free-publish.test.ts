import assert from 'node:assert/strict';
import test from 'node:test';
import { publishFreeUsInsights } from './us-free-publish.ts';

test('free US publisher makes no provider request without an explicit app budget policy', async () => {
	const rawKey = new Uint8Array(32);
	const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: nonce,
			additionalData: new TextEncoder().encode('trendivis.market_credentials.v1:eodhd')
		},
		key,
		new TextEncoder().encode('test-api-key')
	);
	const encodedKey = btoa(String.fromCharCode(...rawKey));
	const encodedNonce = Array.from(nonce);
	const encodedCiphertext = Array.from(new Uint8Array(ciphertext));
	const db = {
		prepare(sql: string) {
			return {
				bind() {
					return this;
				},
				async first() {
					if (sql.includes('insights_latest_snapshots')) return null;
					if (sql.includes('market_credentials'))
						return { format_version: 1, nonce: encodedNonce, ciphertext: encodedCiphertext };
					if (sql.includes('market_budget_policies')) return null;
					throw new Error(`Unexpected query: ${sql}`);
				}
			};
		}
	} as unknown as D1Database;
	let requests = 0;
	const fetcher: typeof fetch = async () => {
		requests++;
		throw new Error('unexpected provider request');
	};
	const result = await publishFreeUsInsights(
		{ DB: db, HISTORY: {} as R2Bucket, MARKET_DATA_VAULT_KEY: encodedKey },
		'2026-12-11',
		fetcher
	);
	assert.equal(result, false);
	assert.equal(requests, 0);
});
