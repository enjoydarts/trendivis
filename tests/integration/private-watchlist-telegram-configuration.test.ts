import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { loadMarketVaultKey } from '../../apps/web/src/lib/server/market-vault.ts';
import { DiscordAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-configuration.ts';
import { TelegramAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-telegram-configuration.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const secret = Buffer.alloc(32, 201).toString('base64');
const destination = { botToken: '123456789:synthetic_telegram_token', chatId: '-1001234567890' };
const active = { enabled: true, sharingAllowed: true, dailyLimit: 9 };
const webhook = 'https://discord.com/api/webhooks/123456789012345678/discord_fixture';
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let key: CryptoKey;
let configuration: TelegramAlertConfiguration;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'002_analysis_batch',
		'008_passkeys',
		'020_analysis_source',
		'021_analysis_scope',
		'027_private_watchlist_outcomes',
		'049_private_watchlist_digests',
		'044_private_watchlist_discord',
		'051_private_watchlist_discord_digest',
		'045_private_watchlist_telegram',
		'052_private_watchlist_telegram_digest'
	]) {
		const sql = await readFile(
			new URL(`../../migrations/${migration}.sql`, import.meta.url),
			'utf8'
		);
		await db.batch(
			sql
				.split(';')
				.filter((part) => part.trim())
				.map((part) => db.prepare(part))
		);
	}
	await db.batch([
		db.prepare("INSERT INTO passkey_owner (id,user_handle) VALUES (1,'owner')"),
		db.prepare(
			"INSERT INTO passkey_credentials (id,label,public_key,sign_count,transports,created_at) VALUES ('key','Synthetic',x'01',0,'[]',0)"
		)
	]);
	const loaded = await loadMarketVaultKey(secret);
	assert.ok(loaded);
	key = loaded;
	configuration = new TelegramAlertConfiguration(db, key);
});
after(async () => runtime.dispose());

async function session(age = 0) {
	const issuedAt = Date.now() - age;
	const tokenHash = randomBytes(32).toString('base64url');
	await db
		.prepare(
			"INSERT INTO passkey_sessions (token_hash,credential_id,issued_at,expires_at) VALUES (?,'key',?,?)"
		)
		.bind(tokenHash, issuedAt, issuedAt + 3_600_000)
		.run();
	return { tokenHash, issuedAt };
}

test('encrypts the bot token and signed chat together, with independently authorized activation', async () => {
	const fresh = await session();
	const stale = await session(360_000);
	await assert.rejects(
		configuration.saveDestination(destination, { ...stale, issuedAt: fresh.issuedAt }),
		{ code: 'fresh_passkey_required', status: 401 }
	);
	await assert.rejects(configuration.saveDestination({ ...destination, chatId: '@alias' }, fresh), {
		code: 'telegram_destination_invalid'
	});
	await assert.rejects(
		configuration.configure(active, fresh, (await configuration.status()).credentialVersion),
		{ code: 'telegram_policy_invalid' }
	);
	await configuration.saveDestination(destination, fresh);
	const before = await configuration.status();
	assert.equal(before.configured, true);
	assert.equal(before.enabled, false);
	assert.equal(before.sharingAllowed, false);
	assert.equal(await configuration.active(), null);
	const stored = await db
		.prepare('SELECT nonce,ciphertext FROM private_watchlist_telegram_policy')
		.first<{ nonce: number[]; ciphertext: number[] }>();
	assert.equal(stored?.nonce.length, 12);
	assert.ok(!Buffer.from(stored!.ciphertext).includes(destination.botToken));
	assert.ok(!Buffer.from(stored!.ciphertext).includes(destination.chatId));
	assert.doesNotMatch(JSON.stringify(before), /123456789/);
	await configuration.configure(active, fresh, (await configuration.status()).credentialVersion);
	assert.deepEqual(await configuration.active(), {
		...destination,
		revision: 2,
		credentialVersion: 1
	});
	await assert.rejects(new TelegramAlertConfiguration(db, null).active(), {
		code: 'telegram_vault_unavailable'
	});
	await configuration.configure({ ...active, enabled: false }, fresh, before.credentialVersion);
	await db
		.prepare(
			"UPDATE private_watchlist_telegram_policy SET rate_limited_until='2027-01-01T00:00:00.000Z'"
		)
		.run();
	await configuration.configure(active, fresh, (await configuration.status()).credentialVersion);
	assert.equal((await configuration.status()).rateLimitedUntil, '2027-01-01T00:00:00.000Z');
	await configuration.saveDestination({ ...destination, chatId: '1234' }, fresh);
	assert.equal((await configuration.status()).rateLimitedUntil, null);
	assert.equal((await configuration.status()).sharingAllowed, false);
	await configuration.configure(active, fresh, (await configuration.status()).credentialVersion);
	assert.equal((await configuration.active())?.credentialVersion, 2);
	await new TelegramAlertConfiguration(db, null).removeDestination(fresh);
	assert.equal((await configuration.status()).configured, false);
});

test('retains the recorded Discord plaintext format and blocks copying encrypted bytes across channels', async () => {
	const fresh = await session();
	const discord = new DiscordAlertConfiguration(db, key);
	const nonce = new Uint8Array(12).fill(30);
	const encoder = new TextEncoder();
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: nonce,
			additionalData: encoder.encode('trendivis.private_watchlist.discord_webhook.v1')
		},
		key,
		encoder.encode(webhook)
	);
	await db
		.prepare(
			'UPDATE private_watchlist_discord_policy SET format_version=1, nonce=?, ciphertext=?, webhook_version=7'
		)
		.bind(nonce.buffer, ciphertext)
		.run();
	await discord.configure(active, fresh, 7);
	assert.deepEqual(await discord.active(), { webhookUrl: webhook, revision: 1, webhookVersion: 7 });
	await db
		.prepare('UPDATE private_watchlist_telegram_policy SET format_version=1, nonce=?, ciphertext=?')
		.bind(nonce.buffer, ciphertext)
		.run();
	await configuration.configure(active, fresh, (await configuration.status()).credentialVersion);
	await assert.rejects(configuration.active(), { code: 'telegram_vault_unavailable' });
});

test('rejects consent from a previous destination even with a fresh owner session', async () => {
	const fresh = await session();
	const old = await session(360_000);
	await configuration.saveDestination(destination, fresh);
	const expected = await configuration.status();
	await configuration.saveDestination({ ...destination, chatId: '1234' }, fresh);
	await assert.rejects(configuration.configure(active, old, expected.credentialVersion), {
		code: 'fresh_passkey_required',
		status: 401
	});
	await assert.rejects(configuration.configure(active, fresh, expected.credentialVersion), {
		code: 'stale_destination',
		status: 409
	});
	const replacement = await configuration.status();
	assert.equal(replacement.credentialVersion, expected.credentialVersion + 1);
	assert.equal(replacement.enabled, false);
	assert.equal(replacement.sharingAllowed, false);
	assert.equal(replacement.activatedAt, null);
	assert.equal(await configuration.active(), null);
	await assert.rejects(configuration.configure(active, fresh, -1), {
		code: 'telegram_policy_invalid'
	});
	await assert.rejects(configuration.configure(active, fresh, Number.MAX_SAFE_INTEGER + 1), {
		code: 'telegram_policy_invalid'
	});
});
