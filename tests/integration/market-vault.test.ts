import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	loadMarketVaultKey,
	MarketVault,
	type MarketVaultProvider
} from '../../apps/web/src/lib/server/market-vault.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const masterSecret = Buffer.alloc(32, 0xfb).toString('base64');
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let vault: MarketVault;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of ['008_passkeys.sql', '009_market_credentials.sql']) {
		const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	await db.batch([
		db.prepare("INSERT INTO passkey_owner (id, user_handle) VALUES (1, 'owner')"),
		db.prepare(
			`INSERT INTO passkey_credentials (id, label, public_key, sign_count, transports, created_at)
			VALUES ('key', 'Test passkey', x'01', 0, '[]', 0)`
		)
	]);
	const key = await loadMarketVaultKey(masterSecret);
	assert.ok(key);
	vault = new MarketVault(db, key);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM market_credentials'),
		db.prepare('DELETE FROM passkey_sessions')
	]);
});

after(async () => runtime.dispose());

async function freshSession() {
	const issuedAt = Date.now();
	const tokenHash = randomBytes(32).toString('base64url');
	await db
		.prepare(
			`INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at)
			VALUES (?, 'key', ?, ?)`
		)
		.bind(tokenHash, issuedAt, issuedAt + 60 * 60 * 1000)
		.run();
	return { tokenHash, issuedAt };
}

function storedCredential(provider: MarketVaultProvider) {
	return db
		.prepare('SELECT nonce, ciphertext FROM market_credentials WHERE provider = ?')
		.bind(provider)
		.first<{ nonce: number[]; ciphertext: number[] }>();
}

test('the vault key accepts exactly 32 bytes of canonical standard base64 and is non-extractable', async () => {
	const key = await loadMarketVaultKey(masterSecret);
	assert.ok(key);
	assert.equal(key.extractable, false);
	for (const invalid of [
		undefined,
		'',
		`${masterSecret}\n`,
		masterSecret.slice(0, -1),
		masterSecret.replace(/s=$/, 't='),
		Buffer.alloc(32, 0xfb).toString('base64url'),
		Buffer.alloc(31).toString('base64'),
		Buffer.alloc(33).toString('base64')
	]) {
		assert.equal(await loadMarketVaultKey(invalid), null);
	}
});

test('a provider key is stored encrypted and its status exposes only whether it is configured', async () => {
	assert.deepEqual(await vault.status(), {
		jquants: { configured: false },
		eodhd: { configured: false }
	});
	assert.equal(await vault.read('jquants'), null);
	const apiKey = 'synthetic-provider-key-秘密';
	await vault.save('jquants', apiKey, await freshSession());
	const row = await storedCredential('jquants');
	assert.ok(row);
	assert.equal(row.nonce.length, 12);
	assert.ok(!Buffer.from(row.ciphertext).includes(Buffer.from(apiKey)));
	assert.deepEqual(await vault.status(), {
		jquants: { configured: true },
		eodhd: { configured: false }
	});
	assert.equal(await vault.read('jquants'), apiKey);
});

test('saving the same key generates a new nonce and a later save replaces it', async () => {
	const session = await freshSession();
	await vault.save('eodhd', 'synthetic-eodhd', session);
	const first = await storedCredential('eodhd');
	await vault.save('eodhd', 'synthetic-eodhd', session);
	const second = await storedCredential('eodhd');
	assert.ok(first && second);
	assert.notDeepEqual(first.nonce, second.nonce);
	assert.notDeepEqual(first.ciphertext, second.ciphertext);
	await vault.save('eodhd', 'replacement-eodhd', session);
	assert.equal(await vault.read('eodhd'), 'replacement-eodhd');
});

test('reading with an incorrect vault key fails without exposing the provider key', async () => {
	await vault.save('eodhd', 'synthetic-eodhd', await freshSession());
	const wrongKey = await loadMarketVaultKey(randomBytes(32).toString('base64'));
	assert.ok(wrongKey);
	const wrongVault = new MarketVault(db, wrongKey);
	assert.equal((await wrongVault.status()).eodhd.configured, true);
	await assert.rejects(wrongVault.read('eodhd'), { code: 'vault_unavailable', status: 503 });
});

test('tampered ciphertext and unsupported encryption versions both fail closed', async () => {
	const session = await freshSession();
	await vault.save('jquants', 'synthetic-jquants', session);
	const row = await storedCredential('jquants');
	assert.ok(row);
	const tampered = Uint8Array.from(row.ciphertext);
	tampered[0] ^= 1;
	await db
		.prepare("UPDATE market_credentials SET ciphertext = ? WHERE provider = 'jquants'")
		.bind(tampered.buffer)
		.run();
	await assert.rejects(vault.read('jquants'), { code: 'vault_unavailable' });

	await vault.save('jquants', 'synthetic-jquants', session);
	await db
		.prepare("UPDATE market_credentials SET format_version = 2 WHERE provider = 'jquants'")
		.run();
	await assert.rejects(vault.read('jquants'), { code: 'vault_unavailable' });
});

test('moving a credential to another provider prevents decryption', async () => {
	const session = await freshSession();
	await vault.save('jquants', 'synthetic-jquants', session);
	await db
		.prepare("UPDATE market_credentials SET provider = 'eodhd' WHERE provider = 'jquants'")
		.run();
	await assert.rejects(vault.read('eodhd'), { code: 'vault_unavailable' });
	await assert.rejects(vault.save('unknown' as MarketVaultProvider, 'synthetic', session), {
		code: 'vault_unavailable'
	});
});

test('removing a provider credential is idempotent with a fresh session', async () => {
	const session = await freshSession();
	await vault.save('jquants', 'synthetic-jquants', session);
	await vault.save('eodhd', 'synthetic-eodhd', session);
	await vault.remove('jquants', session);
	await vault.remove('jquants', session);
	assert.deepEqual(await vault.status(), {
		jquants: { configured: false },
		eodhd: { configured: true }
	});
	assert.equal(await vault.read('jquants'), null);
	assert.equal(await vault.read('eodhd'), 'synthetic-eodhd');
});

test('stale, expired and revoked sessions cannot save or remove credentials', async () => {
	const session = await freshSession();
	await vault.save('jquants', 'synthetic-jquants', session);
	const stale = await freshSession();
	await db
		.prepare('UPDATE passkey_sessions SET issued_at = ? WHERE token_hash = ?')
		.bind(Date.now() - 6 * 60 * 1000, stale.tokenHash)
		.run();
	const expired = await freshSession();
	await db
		.prepare('UPDATE passkey_sessions SET expires_at = 0 WHERE token_hash = ?')
		.bind(expired.tokenHash)
		.run();
	const revoked = await freshSession();
	await db
		.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?')
		.bind(revoked.tokenHash)
		.run();

	for (const invalidSession of [stale, expired, revoked]) {
		const error = { code: 'fresh_passkey_required', status: 401 };
		await assert.rejects(vault.save('jquants', 'blocked-overwrite', invalidSession), error);
		await assert.rejects(vault.remove('jquants', invalidSession), error);
		await assert.rejects(vault.remove('eodhd', invalidSession), error);
	}
	assert.equal(await vault.read('jquants'), 'synthetic-jquants');
});
