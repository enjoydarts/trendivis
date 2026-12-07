import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { loadMarketVaultKey } from '../../apps/web/src/lib/server/market-vault.ts';
import { DiscordAlertConfiguration } from '../../apps/web/src/lib/server/v03/private-watchlist-discord-configuration.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const secret = Buffer.alloc(32, 201).toString('base64');
const target = 'https://discord.com/api/webhooks/123456789012345678/private_fixture_token';
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let key: CryptoKey;
let config: DiscordAlertConfiguration;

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
		'051_private_watchlist_discord_digest'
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
	config = new DiscordAlertConfiguration(db, key);
});
beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM passkey_sessions'),
		db.prepare('DELETE FROM private_watchlist_discord_alerts'),
		db.prepare('DELETE FROM private_watchlist_signals'),
		db.prepare(`UPDATE private_watchlist_discord_policy SET enabled=0,sharing_allowed=0,activated_at=NULL,
			revision=0,webhook_version=0,daily_limit=10,cadence='immediate',format_version=NULL,nonce=NULL,
			ciphertext=NULL,rate_limited_until=NULL`)
	]);
});
after(async () => runtime.dispose());

async function session(age = 0) {
	const issuedAt = Date.now() - age;
	const tokenHash = randomBytes(32).toString('base64url');
	await db
		.prepare(
			'INSERT INTO passkey_sessions (token_hash,credential_id,issued_at,expires_at) VALUES (?, ?, ?, ?)'
		)
		.bind(tokenHash, 'key', issuedAt, issuedAt + 3600_000)
		.run();
	return { tokenHash, issuedAt };
}

const enabled = { enabled: true, sharingAllowed: true, dailyLimit: 12 };

test('requires the exact fresh persisted passkey and keeps the webhook encrypted and out of status', async () => {
	const fresh = await session();
	const old = await session(360_000);
	const denied = { code: 'fresh_passkey_required', status: 401 };
	await assert.rejects(config.saveWebhook(target, { ...old, issuedAt: fresh.issuedAt }), denied);
	await assert.rejects(config.saveWebhook(target, { ...fresh, tokenHash: 'invalid' }), denied);
	assert.equal((await config.status()).configured, false);
	await config.saveWebhook(target, fresh);
	const stored = await db
		.prepare('SELECT nonce,ciphertext FROM private_watchlist_discord_policy')
		.first<{ nonce: number[]; ciphertext: number[] }>();
	assert.equal(stored?.nonce.length, 12);
	assert.doesNotMatch(Buffer.from(stored!.ciphertext).toString('utf8'), /private_fixture_token/);
	assert.deepEqual(await config.status(), {
		configured: true,
		enabled: false,
		sharingAllowed: false,
		dailyLimit: 10,
		cadence: 'immediate',
		activatedAt: null,
		rateLimitedUntil: null,
		credentialVersion: 1
	});
	assert.equal(await config.active(), null);
	await config.configure(enabled, fresh, 1);
	assert.deepEqual(await config.active(), { webhookUrl: target, revision: 2, webhookVersion: 1 });
	await assert.rejects(config.configure({ ...enabled, cadence: 'daily_digest' }, old, 1), denied);
	await config.configure({ ...enabled, cadence: 'daily_digest' }, fresh, 1);
	await config.configure({ ...enabled, dailyLimit: 5 }, fresh, 1);
	assert.equal((await config.status()).cadence, 'daily_digest');
	assert.doesNotMatch(JSON.stringify(await config.status()), /private_fixture_token/);
	await db.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?').bind(fresh.tokenHash).run();
	await assert.rejects(config.removeWebhook(fresh), denied);
	assert.equal((await config.status()).enabled, true);
});

test('activation requires consent and a configured vault; pause preserves the rate limit and replacement resets consent', async () => {
	const fresh = await session();
	await assert.rejects(config.configure(enabled, fresh, 0), { code: 'discord_policy_invalid' });
	await assert.rejects(config.saveWebhook(target + '?wait=true', fresh), {
		code: 'discord_webhook_invalid'
	});
	await config.saveWebhook(target, fresh);
	await assert.rejects(config.configure({ ...enabled, sharingAllowed: false }, fresh, 1), {
		code: 'discord_policy_invalid'
	});
	await config.configure(enabled, fresh, 1);
	await db
		.prepare(
			"UPDATE private_watchlist_discord_policy SET rate_limited_until='2027-01-01T00:00:00.000Z'"
		)
		.run();
	await config.configure({ ...enabled, enabled: false }, fresh, 1);
	assert.equal(await config.active(), null);
	assert.equal((await config.status()).rateLimitedUntil, '2027-01-01T00:00:00.000Z');
	await config.configure(enabled, fresh, 1);
	const firstNonce = await db
		.prepare('SELECT nonce FROM private_watchlist_discord_policy')
		.first('nonce');
	await config.saveWebhook(target, fresh);
	assert.notDeepEqual(
		await db.prepare('SELECT nonce FROM private_watchlist_discord_policy').first('nonce'),
		firstNonce
	);
	assert.deepEqual(await config.status(), {
		configured: true,
		enabled: false,
		sharingAllowed: false,
		dailyLimit: 12,
		cadence: 'immediate',
		activatedAt: null,
		rateLimitedUntil: null,
		credentialVersion: 2
	});
	await new DiscordAlertConfiguration(db, null).removeWebhook(fresh);
	assert.equal((await config.status()).configured, false);
});

test('replacement suppresses only unstarted work and proofs of expired sessions cannot suppress anything', async () => {
	const fresh = await session();
	await config.saveWebhook(target, fresh);
	await config.configure(enabled, fresh, 1);
	const at = '2026-12-04T08:00:00.000Z';
	const expires = '2026-12-04T08:02:00.000Z';
	for (const [id, status, lease, sendingAt] of [
		['pending', 'pending', null, null],
		['claimed', 'leased', 'claim', null],
		['sending', 'leased', 'dispatch', at]
	] as const) {
		await db.batch([
			db
				.prepare(
					`INSERT INTO private_watchlist_signals
				(event_id,instrument_id,first_run_key,first_published_at,event_json,first_input_manifest_hash,first_session_date)
				VALUES (?,'jquants:72030','first',?,'{}','manifest','2026-12-04')`
				)
				.bind(id, at),
			db
				.prepare(
					`INSERT INTO private_watchlist_discord_alerts
				(event_id,destination,first_run_key,first_published_at,instrument_id,strategy_id,direction,admission_day,admitted,
				 cooldown_until_date,status,payload_json,created_at,available_at,lease_token,lease_expires_at,sending_at)
				VALUES (?,'discord','first',?,'jquants:72030','breakout_20','bull','2026-12-04',1,
				 '2026-12-12',?,'{}',?,?,?,?,?)`
				)
				.bind(id, at, status, at, at, lease, lease ? expires : null, sendingAt)
		]);
	}
	const journal = () =>
		db
			.prepare(
				`SELECT event_id,status,sending_at,lease_token,reason
		FROM private_watchlist_discord_alerts ORDER BY id`
			)
			.all();
	const before = await journal();
	await assert.rejects(config.removeWebhook(await session(360_000)), {
		code: 'fresh_passkey_required'
	});
	assert.deepEqual((await journal()).results, before.results);

	// D1 must roll back the authenticated policy update if its associated cleanup cannot commit.
	await db
		.prepare(
			`CREATE TRIGGER test_fail_discord_cleanup
		BEFORE UPDATE ON private_watchlist_discord_alerts
		WHEN OLD.event_id='claimed' BEGIN SELECT RAISE(ABORT, 'test abort'); END`
		)
		.run();
	await assert.rejects(config.saveWebhook(target + '2', fresh), {
		code: 'discord_vault_unavailable'
	});
	assert.deepEqual(await config.active(), { webhookUrl: target, revision: 2, webhookVersion: 1 });
	assert.deepEqual((await journal()).results, before.results);
	await db.prepare('DROP TRIGGER test_fail_discord_cleanup').run();

	await config.saveWebhook(target + '2', fresh);
	assert.deepEqual((await journal()).results, [
		{
			event_id: 'pending',
			status: 'suppressed',
			sending_at: null,
			lease_token: null,
			reason: 'disabled'
		},
		{
			event_id: 'claimed',
			status: 'suppressed',
			sending_at: null,
			lease_token: null,
			reason: 'disabled'
		},
		{ event_id: 'sending', status: 'leased', sending_at: at, lease_token: 'dispatch', reason: null }
	]);
	assert.equal(await config.active(), null);
	assert.equal((await config.status()).sharingAllowed, false);
});
