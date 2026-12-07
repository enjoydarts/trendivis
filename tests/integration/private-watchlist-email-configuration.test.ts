import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { loadMarketVaultKey } from '../../apps/web/src/lib/server/market-vault.ts';
import { EmailAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-email-configuration.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const destination = { from: 'signals+daily@sender.invalid', to: 'owner@recipient.invalid' };
const active = { enabled: true, sharingAllowed: true, dailyLimit: 9 };
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let key: CryptoKey;
let configuration: EmailAlertConfiguration;

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const migration of [
		'002_analysis_batch',
		'008_passkeys',
		'020_analysis_source',
		'021_analysis_scope',
		'027_private_watchlist_outcomes',
		'049_private_watchlist_digests',
		'047_private_watchlist_email_alerts',
		'053_private_watchlist_email_digest'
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
	const loaded = await loadMarketVaultKey(Buffer.alloc(32, 212).toString('base64'));
	assert.ok(loaded);
	key = loaded;
	configuration = new EmailAlertConfiguration(db, key);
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

test('requires authentic fresh owner and consent and protects both mailboxes in the vault', async () => {
	const fresh = await session();
	const stale = await session(360_000);
	await assert.rejects(
		configuration.saveDestination(destination, { ...stale, issuedAt: fresh.issuedAt }),
		{ code: 'fresh_passkey_required' }
	);
	await assert.rejects(
		configuration.saveDestination(
			{ ...destination, from: 'Display <' + destination.from + '>' },
			fresh
		),
		{ code: 'email_destination_invalid' }
	);
	await assert.rejects(configuration.configure(active, fresh, 0), { code: 'email_policy_invalid' });
	await configuration.saveDestination(destination, fresh);
	const status = await configuration.status();
	assert.equal(status.configured, true);
	assert.equal(status.enabled, false);
	assert.equal(status.sharingAllowed, false);
	for (const mailbox of Object.values(destination))
		assert.ok(!JSON.stringify(status).includes(mailbox));
	assert.equal(await configuration.active(), null);
	const stored = await db
		.prepare('SELECT nonce, ciphertext FROM private_watchlist_email_policy')
		.first<{ nonce: number[]; ciphertext: number[] }>();
	assert.equal(stored?.nonce.length, 12);
	for (const mailbox of Object.values(destination))
		assert.ok(!Buffer.from(stored!.ciphertext).includes(mailbox));
	await configuration.configure(active, fresh, status.credentialVersion);
	assert.deepEqual(await configuration.active(), {
		...destination,
		revision: 2,
		credentialVersion: 1
	});
	await assert.rejects(new EmailAlertConfiguration(db, null).active(), {
		code: 'email_vault_unavailable'
	});
});

test('replacement clears activation and rejects consent for the old destination', async () => {
	const fresh = await session();
	const previous = (await configuration.status()).credentialVersion;
	await configuration.saveDestination(
		{ ...destination, to: 'replacement@recipient.invalid' },
		fresh
	);
	await assert.rejects(configuration.configure(active, fresh, previous), {
		code: 'stale_destination'
	});
	assert.equal(await configuration.active(), null);
	const status = await configuration.status();
	assert.equal(status.sharingAllowed, false);
	assert.equal(status.activatedAt, null);
	assert.equal(status.rateLimitedUntil, null);
	await new EmailAlertConfiguration(db, null).removeDestination(fresh);
	assert.equal((await configuration.status()).configured, false);
});
