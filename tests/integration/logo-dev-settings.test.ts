import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	logoDevCredentialStatus,
	LogoDevVault,
	resolveLogoDevPublishableKey
} from '../../apps/web/src/lib/server/logo-dev-settings.ts';

test('Logo.dev keys are encrypted, status omits secrets, and clear disables environment fallback', async () => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB']
	});
	try {
		const db = await runtime.getD1Database('DB');
		for (const migration of ['008_passkeys.sql', '069_logo_dev_credentials.sql']) {
			const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
			await db.batch(
				sql
					.split(';')
					.map((part) => part.trim())
					.filter(Boolean)
					.map((part) => db.prepare(part))
			);
		}
		const now = Date.now();
		const expiresAt = now + 3_600_000;
		await db.prepare("INSERT INTO passkey_owner (id, user_handle) VALUES (1, 'test-owner')").run();
		await db
			.prepare(
				`INSERT INTO passkey_credentials
			(id, label, public_key, sign_count, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)`
			)
			.bind('credential', 'test', new Uint8Array([1]), 0, '[]', now)
			.run();
		await db
			.prepare(
				'INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at) VALUES (?, ?, ?, ?)'
			)
			.bind('fresh-session', 'credential', now, expiresAt)
			.run();
		const session = {
			tokenHash: 'fresh-session',
			credentialId: 'credential',
			issuedAt: now,
			expiresAt
		};
		const raw = crypto.getRandomValues(new Uint8Array(32));
		const vaultKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
			'encrypt',
			'decrypt'
		]);
		const vault = new LogoDevVault(db, vaultKey);
		const saved = 'pk_test_publishable_value';

		assert.deepEqual(await logoDevCredentialStatus(db, 'pk_environment_key'), {
			configured: true,
			source: 'environment'
		});
		assert.equal(
			await resolveLogoDevPublishableKey(db, undefined, 'pk_environment_key'),
			'pk_environment_key'
		);
		await vault.save(saved, session);
		assert.deepEqual(await logoDevCredentialStatus(db, 'pk_environment_key'), {
			configured: true,
			source: 'database'
		});
		assert.equal(await resolveLogoDevPublishableKey(db, btoa(String.fromCharCode(...raw))), saved);
		const row = await db
			.prepare('SELECT ciphertext FROM logo_dev_credentials WHERE id = 1')
			.first<{ ciphertext: number[] }>();
		assert.ok(row?.ciphertext);
		assert.equal(new TextDecoder().decode(Uint8Array.from(row.ciphertext)).includes(saved), false);

		await vault.remove(session);
		assert.deepEqual(await logoDevCredentialStatus(db, 'pk_environment_key'), {
			configured: false,
			source: 'none'
		});
		assert.equal(
			await resolveLogoDevPublishableKey(
				db,
				btoa(String.fromCharCode(...raw)),
				'pk_environment_key'
			),
			undefined
		);
	} finally {
		await runtime.dispose();
	}
});
