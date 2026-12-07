import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { PasskeyStore } from '../../apps/web/src/lib/server/passkeys.ts';

const origin = new URL('https://trendivis.example.test:8443');
const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let store: PasskeyStore;

before(async () => {
	db = await runtime.getD1Database('DB');
	const migration = await readFile(
		new URL('../../migrations/008_passkeys.sql', import.meta.url),
		'utf8'
	);
	await db.batch(
		migration
			.split(';')
			.filter((sql) => sql.trim())
			.map((sql) => db.prepare(sql))
	);
	store = new PasskeyStore(db, origin);
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM passkey_flows'),
		db.prepare('DELETE FROM passkey_sessions'),
		db.prepare('DELETE FROM passkey_credentials'),
		db.prepare('DELETE FROM passkey_owner')
	]);
});

after(() => runtime.dispose());

function authenticator() {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
	const publicJwk = publicKey.export({ format: 'jwk' });
	const id = randomBytes(32);
	const credentialId = id.toString('base64url');
	const coseKey = Buffer.concat([
		Buffer.from('a5010203262001215820', 'hex'),
		Buffer.from(publicJwk.x!, 'base64url'),
		Buffer.from('225820', 'hex'),
		Buffer.from(publicJwk.y!, 'base64url')
	]);

	function clientData(type: string, challenge: string, clientOrigin = origin.origin) {
		return Buffer.from(
			JSON.stringify({ type, challenge, origin: clientOrigin, crossOrigin: false })
		);
	}

	function authenticatorData(flags: number, counter: number) {
		const signCount = Buffer.alloc(4);
		signCount.writeUInt32BE(counter);
		return Buffer.concat([
			createHash('sha256').update(origin.hostname).digest(),
			Buffer.from([flags]),
			signCount
		]);
	}

	const common = {
		id: credentialId,
		rawId: credentialId,
		type: 'public-key',
		clientExtensionResults: {}
	};
	return {
		id: credentialId,
		register(challenge: string, userVerified = true) {
			const data = Buffer.concat([
				authenticatorData(userVerified ? 0x45 : 0x41, 0),
				Buffer.alloc(16),
				Buffer.from([0, id.length]),
				id,
				coseKey
			]);
			// CBOR map: fmt = none, attStmt = {}, authData = bytes.
			const attestation = Buffer.concat([
				Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'),
				Buffer.from([data.length]),
				data
			]);
			return {
				...common,
				response: {
					clientDataJSON: clientData('webauthn.create', challenge).toString('base64url'),
					attestationObject: attestation.toString('base64url'),
					transports: ['usb']
				}
			};
		},
		assert(challenge: string, counter: number, options?: { origin?: string; verified?: boolean }) {
			const data = authenticatorData(options?.verified === false ? 0x01 : 0x05, counter);
			const client = clientData('webauthn.get', challenge, options?.origin);
			const signedData = Buffer.concat([data, createHash('sha256').update(client).digest()]);
			return {
				...common,
				response: {
					clientDataJSON: client.toString('base64url'),
					authenticatorData: data.toString('base64url'),
					signature: sign('sha256', signedData, privateKey).toString('base64url')
				}
			};
		}
	};
}

async function enrollOwner() {
	const key = authenticator();
	const flow = await store.begin('setup');
	const { token } = await store.complete(
		'setup',
		flow.flowToken,
		key.register(flow.options.challenge),
		undefined,
		'Primary key'
	);
	assert.ok(token);
	const session = await store.session(token);
	assert.ok(session);
	return { key, token, session };
}

test('first passkey creates the only owner and returns a revocable session', async () => {
	assert.equal(await store.hasOwner(), false);
	const { key, token, session } = await enrollOwner();
	assert.equal(await store.hasOwner(), true);
	const { id, label } = (await store.listCredentials())[0];
	assert.equal(id, key.id);
	assert.equal(label, 'Primary key');
	assert.notEqual(session.tokenHash, token);
	await assert.rejects(store.begin('setup'), { code: 'already_setup' });
	await store.revokeSession(token);
	assert.equal(await store.session(token), null);
	assert.equal(await store.session('wrong'), null);
});

test('setup and additional passkeys offer ES256 first and omit ML-DSA', async () => {
	const expected = [-7, -8, -257]; // ES256, EdDSA, RS256.
	const setup = await store.begin('setup');
	assert.ok('pubKeyCredParams' in setup.options);
	assert.deepEqual(
		setup.options.pubKeyCredParams.map(({ alg }) => alg),
		expected
	);

	const { session } = await enrollOwner();
	const add = await store.begin('add', session);
	assert.ok('pubKeyCredParams' in add.options);
	assert.deepEqual(
		add.options.pubKeyCredParams.map(({ alg }) => alg),
		expected
	);
});

test('only one registration can create the owner when setup finishes concurrently', async () => {
	const [first, second] = await Promise.all([store.begin('setup'), store.begin('setup')]);
	const results = await Promise.allSettled([
		store.complete('setup', first.flowToken, authenticator().register(first.options.challenge)),
		store.complete('setup', second.flowToken, authenticator().register(second.options.challenge))
	]);
	assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
	assert.equal((await store.listCredentials()).length, 1);
});

test('login verifies the exact origin, user verification, credential signature and increasing counter', async () => {
	const { key } = await enrollOwner();
	const wrongKey = authenticator();
	const attempts = [
		(challenge: string) => key.assert(challenge, 1, { origin: 'https://trendivis.example.test' }),
		(challenge: string) => key.assert(challenge, 1, { verified: false }),
		() => key.assert(randomBytes(32).toString('base64url'), 1),
		(challenge: string) => {
			const forged = wrongKey.assert(challenge, 1);
			return { ...forged, id: key.id, rawId: key.id };
		}
	];
	for (const attempt of attempts) {
		const { flowToken, options } = await store.begin('login');
		await assert.rejects(store.complete('login', flowToken, attempt(options.challenge)), {
			code: 'invalid_passkey'
		});
	}
	const flow = await store.begin('login');
	const assertion = key.assert(flow.options.challenge, 1);
	const response = { ...assertion, response: { ...assertion.response, userHandle: null } };
	const { token } = await store.complete('login', flow.flowToken, response);
	assert.ok(await store.session(token));
	await assert.rejects(store.complete('login', flow.flowToken, assertion), {
		code: 'invalid_flow'
	});
	const newFlow = await store.begin('login');
	await assert.rejects(
		store.complete('login', newFlow.flowToken, key.assert(newFlow.options.challenge, 1)),
		{ code: 'invalid_passkey' }
	);
	assert.ok((await store.listCredentials())[0].lastUsedAt);
});

test('expired challenges and sessions fail closed', async () => {
	const { key, token } = await enrollOwner();
	const { flowToken, options } = await store.begin('login');
	await db.prepare('UPDATE passkey_flows SET expires_at = 0').run();
	await assert.rejects(store.complete('login', flowToken, key.assert(options.challenge, 1)), {
		code: 'invalid_flow'
	});
	await db.prepare('UPDATE passkey_sessions SET expires_at = 0').run();
	assert.equal(await store.session(token), null);
});

test('adding a passkey is bound to a fresh session and keeps a YubiKey-compatible USB transport', async () => {
	const { key, session } = await enrollOwner();
	const add = await store.begin('add', session);
	assert.ok('authenticatorSelection' in add.options);
	assert.equal(add.options.authenticatorSelection?.authenticatorAttachment, undefined);
	assert.equal(add.options.authenticatorSelection?.userVerification, 'required');

	const login = await store.begin('login');
	const { token } = await store.complete(
		'login',
		login.flowToken,
		key.assert(login.options.challenge, 1)
	);
	const anotherSession = await store.session(token);
	assert.ok(anotherSession);
	const spare = authenticator();
	const registration = spare.register(add.options.challenge);
	await assert.rejects(store.complete('add', add.flowToken, registration, anotherSession), {
		code: 'invalid_flow'
	});
	await store.complete('add', add.flowToken, registration, session, 'YubiKey');
	const nextLogin = await store.begin('login');
	assert.ok('allowCredentials' in nextLogin.options);
	assert.deepEqual(
		nextLogin.options.allowCredentials?.find(({ id }) => id === spare.id)?.transports,
		['usb']
	);
	const spareLogin = await store.complete(
		'login',
		nextLogin.flowToken,
		spare.assert(nextLogin.options.challenge, 1)
	);
	assert.ok(await store.session(spareLogin.token));

	await store.removeCredential(spare.id, session);
	assert.equal(await store.session(spareLogin.token), null);
	await assert.rejects(store.removeCredential(key.id, session), { code: 'last_passkey' });
	await db.prepare('UPDATE passkey_sessions SET issued_at = 0').run();
	await assert.rejects(store.begin('add', session), { code: 'fresh_passkey_required' });
	await assert.rejects(store.removeCredential(key.id, session), { code: 'fresh_passkey_required' });
});
