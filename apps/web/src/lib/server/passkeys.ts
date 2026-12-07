import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
	type AuthenticationResponseJSON,
	type AuthenticatorTransport,
	type RegistrationResponseJSON,
	type WebAuthnCredential
} from '@simplewebauthn/server';
import { COSEALG } from '@simplewebauthn/server/helpers';

export const PASSKEY_SESSION_MAX_AGE = 12 * 60 * 60;
export const PASSKEY_FLOW_MAX_AGE = 5 * 60;
export const PASSKEY_FRESH_MAX_AGE = 5 * 60;
const freshDuration = PASSKEY_FRESH_MAX_AGE * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const encodedPattern = /^[A-Za-z0-9_-]+$/;
// Some authenticators can enroll ML-DSA credentials that they cannot use to sign in.
const registrationAlgorithms = [COSEALG.ES256, COSEALG.EdDSA, COSEALG.RS256];

export type PasskeyKind = 'setup' | 'login' | 'add';

export interface PasskeySession {
	tokenHash: string;
	issuedAt: number;
}

export interface PasskeySummary {
	id: string;
	label: string;
	createdAt: number;
	lastUsedAt: number | null;
}

export class PasskeyError extends Error {
	readonly status: 400 | 401 | 404 | 409;
	readonly code: string;

	constructor(status: PasskeyError['status'], code: string, message: string) {
		super(message);
		this.name = 'PasskeyError';
		this.status = status;
		this.code = code;
	}
}

interface FlowRow {
	challenge: string;
	user_handle: string | null;
}

interface CredentialRow {
	public_key: number[];
	sign_count: number;
}

function encode(data: Uint8Array) {
	return btoa(String.fromCharCode(...data))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
}

function decode(data: string) {
	return Uint8Array.from(atob(data.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
		char.charCodeAt(0)
	);
}

function randomToken() {
	return encode(crypto.getRandomValues(new Uint8Array(32)));
}

async function tokenHash(token: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
	return encode(new Uint8Array(digest));
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEncoded(value: unknown, maxLength: number): value is string {
	return typeof value === 'string' && value.length <= maxLength && encodedPattern.test(value);
}

function isCredentialId(value: unknown): value is string {
	return isEncoded(value, 1364);
}

function invalidPasskey() {
	return new PasskeyError(400, 'invalid_passkey', 'The passkey response could not be verified');
}

function alreadySetup() {
	return new PasskeyError(409, 'already_setup', 'The owner already has a passkey');
}

function freshPasskeyRequired() {
	return new PasskeyError(
		401,
		'fresh_passkey_required',
		'Sign in with a passkey again to manage passkeys'
	);
}

function parseResponse(value: unknown, kind: 'login'): AuthenticationResponseJSON;
function parseResponse(value: unknown, kind: 'registration'): RegistrationResponseJSON;
function parseResponse(value: unknown, kind: 'login' | 'registration') {
	if (
		!isObject(value) ||
		value.type !== 'public-key' ||
		!isCredentialId(value.id) ||
		value.rawId !== value.id ||
		!isObject(value.response) ||
		!isObject(value.clientExtensionResults)
	) {
		throw invalidPasskey();
	}
	const response = value.response;
	if (!isEncoded(response.clientDataJSON, 8192)) throw invalidPasskey();
	const clientData: unknown = JSON.parse(
		new TextDecoder('utf-8', { fatal: true }).decode(decode(response.clientDataJSON))
	);
	if (
		!isObject(clientData) ||
		(clientData.crossOrigin !== undefined && clientData.crossOrigin !== false) ||
		clientData.topOrigin !== undefined
	) {
		throw invalidPasskey();
	}

	if (kind === 'login') {
		if (
			!isEncoded(response.authenticatorData, 8192) ||
			!isEncoded(response.signature, 4096) ||
			(response.userHandle != null && !isEncoded(response.userHandle, 86))
		) {
			throw invalidPasskey();
		}
		if (response.userHandle === null) {
			return {
				...value,
				response: { ...response, userHandle: undefined }
			} as unknown as AuthenticationResponseJSON;
		}
	} else if (
		!isEncoded(response.attestationObject, 32768) ||
		(response.transports !== undefined &&
			(!Array.isArray(response.transports) ||
				response.transports.length > 8 ||
				!response.transports.every(
					(transport) => typeof transport === 'string' && /^[a-z-]{1,24}$/.test(transport)
				)))
	) {
		throw invalidPasskey();
	}
	return value as unknown as AuthenticationResponseJSON | RegistrationResponseJSON;
}

const activeFreshSession = `SELECT 1 FROM passkey_sessions
	WHERE token_hash = ? AND expires_at > ? AND issued_at >= ?`;

export class PasskeyStore {
	private readonly db: D1Database;
	private readonly origin: string;
	private readonly rpID: string;

	constructor(db: D1Database, origin: URL) {
		this.db = db;
		this.origin = origin.origin;
		this.rpID = origin.hostname;
	}

	async hasOwner() {
		return (await this.ownerHandle()) !== null;
	}

	private ownerHandle() {
		return this.db
			.prepare('SELECT user_handle FROM passkey_owner WHERE id = 1')
			.first<string>('user_handle');
	}

	async session(token?: string): Promise<PasskeySession | null> {
		if (!token || !tokenPattern.test(token)) return null;
		return this.db
			.prepare(
				'SELECT token_hash AS tokenHash, issued_at AS issuedAt FROM passkey_sessions WHERE token_hash = ? AND expires_at > ?'
			)
			.bind(await tokenHash(token), Date.now())
			.first<PasskeySession>();
	}

	async revokeSession(token?: string) {
		if (!token || !tokenPattern.test(token)) return;
		await this.db
			.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?')
			.bind(await tokenHash(token))
			.run();
	}

	private async requireFreshSession(session?: PasskeySession) {
		const now = Date.now();
		if (
			!session ||
			!(await this.db
				.prepare(activeFreshSession)
				.bind(session.tokenHash, now, now - freshDuration)
				.first())
		) {
			throw freshPasskeyRequired();
		}
		return session.tokenHash;
	}

	async begin(kind: PasskeyKind, session?: PasskeySession) {
		const owner = await this.ownerHandle();
		const sessionHash = kind === 'add' ? await this.requireFreshSession(session) : null;
		if (kind === 'setup' && owner) throw alreadySetup();
		if (kind !== 'setup' && !owner)
			throw new PasskeyError(409, 'setup_required', 'Set up the owner passkey first');

		const flowToken = randomToken();
		const userHandle = owner ?? randomToken();
		const { results } = await this.db
			.prepare('SELECT id, transports FROM passkey_credentials')
			.all<Pick<WebAuthnCredential, 'id'> & { transports: string }>();
		const credentials = results.map(({ id, transports }) => ({
			id,
			transports: JSON.parse(transports) as AuthenticatorTransport[]
		}));
		const options =
			kind === 'login'
				? await generateAuthenticationOptions({
						rpID: this.rpID,
						allowCredentials: credentials,
						userVerification: 'required',
						timeout: PASSKEY_FLOW_MAX_AGE * 1000
					})
				: await generateRegistrationOptions({
						rpName: 'Trendivis',
						rpID: this.rpID,
						userID: decode(userHandle),
						userName: 'owner',
						userDisplayName: 'Trendivis owner',
						attestationType: 'none',
						supportedAlgorithmIDs: registrationAlgorithms,
						authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
						excludeCredentials: credentials,
						timeout: PASSKEY_FLOW_MAX_AGE * 1000
					});
		const now = Date.now();
		const [, , inserted] = await this.db.batch([
			this.db.prepare('DELETE FROM passkey_sessions WHERE expires_at <= ?').bind(now),
			this.db.prepare('DELETE FROM passkey_flows WHERE expires_at <= ?').bind(now),
			this.db
				.prepare(
					`INSERT INTO passkey_flows
				(token_hash, kind, challenge, user_handle, session_hash, expires_at)
				SELECT ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (${activeFreshSession})`
				)
				.bind(
					await tokenHash(flowToken),
					kind,
					options.challenge,
					kind === 'setup' ? userHandle : null,
					sessionHash,
					now + PASSKEY_FLOW_MAX_AGE * 1000,
					sessionHash,
					sessionHash,
					now,
					now - freshDuration
				)
		]);
		if (!inserted.meta.changes) throw freshPasskeyRequired();
		return { flowToken, options };
	}

	async complete(
		kind: PasskeyKind,
		flowToken: string | undefined,
		response: unknown,
		session?: PasskeySession,
		label?: string
	): Promise<{ token?: string; label?: string }> {
		const sessionHash = kind === 'add' ? await this.requireFreshSession(session) : null;
		const flow =
			flowToken && tokenPattern.test(flowToken)
				? await this.db
						.prepare(
							`DELETE FROM passkey_flows
				WHERE token_hash = ? AND kind = ? AND session_hash IS ? AND expires_at > ?
				RETURNING challenge, user_handle`
						)
						.bind(await tokenHash(flowToken), kind, sessionHash, Date.now())
						.first<FlowRow>()
				: null;
		if (!flow)
			throw new PasskeyError(
				400,
				'invalid_flow',
				'The passkey request expired or has already been used'
			);
		if (kind === 'login') return { token: await this.authenticate(response, flow.challenge) };
		if (kind === 'setup' && (await this.hasOwner())) throw alreadySetup();

		const credential = await this.verifyRegistration(response, flow.challenge);
		const createdAt = Date.now();
		const name = label?.trim().slice(0, 80) || 'Passkey';
		const values = [
			credential.id,
			name,
			credential.publicKey.slice().buffer,
			credential.counter,
			JSON.stringify(credential.transports ?? []),
			createdAt
		] as const;
		if (kind === 'add') {
			const result = await this.db
				.prepare(
					`INSERT INTO passkey_credentials
				(id, label, public_key, sign_count, transports, created_at)
				SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (${activeFreshSession}) ON CONFLICT(id) DO NOTHING`
				)
				.bind(...values, sessionHash, createdAt, createdAt - freshDuration)
				.run();
			if (!result.meta.changes) {
				await this.requireFreshSession(session);
				throw new PasskeyError(409, 'existing_passkey', 'This passkey is already registered');
			}
			return { label: name };
		}

		const token = randomToken();
		try {
			await this.db.batch([
				this.db
					.prepare('INSERT INTO passkey_owner (id, user_handle) VALUES (1, ?)')
					.bind(flow.user_handle),
				this.db
					.prepare(
						`INSERT INTO passkey_credentials
					(id, label, public_key, sign_count, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)`
					)
					.bind(...values),
				this.db
					.prepare(
						`INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at)
					VALUES (?, ?, ?, ?)`
					)
					.bind(
						await tokenHash(token),
						credential.id,
						createdAt,
						createdAt + PASSKEY_SESSION_MAX_AGE * 1000
					)
			]);
		} catch (error) {
			if (await this.hasOwner()) throw alreadySetup();
			throw error;
		}
		return { token, label: name };
	}

	private async verifyRegistration(value: unknown, challenge: string) {
		try {
			const response = parseResponse(value, 'registration');
			const { verified, registrationInfo } = await verifyRegistrationResponse({
				response,
				expectedChallenge: challenge,
				expectedOrigin: this.origin,
				expectedRPID: this.rpID,
				supportedAlgorithmIDs: registrationAlgorithms,
				requireUserPresence: true,
				requireUserVerification: true
			});
			if (verified && registrationInfo) return registrationInfo.credential;
		} catch {
			throw invalidPasskey();
		}
		throw invalidPasskey();
	}

	private async authenticate(value: unknown, challenge: string) {
		let response: AuthenticationResponseJSON;
		try {
			response = parseResponse(value, 'login');
		} catch {
			throw invalidPasskey();
		}
		const credential = await this.db
			.prepare('SELECT public_key, sign_count FROM passkey_credentials WHERE id = ?')
			.bind(response.id)
			.first<CredentialRow>();
		if (
			!credential ||
			(response.response.userHandle !== undefined &&
				response.response.userHandle !== (await this.ownerHandle()))
		)
			throw invalidPasskey();

		let counter: number;
		try {
			const { verified, authenticationInfo } = await verifyAuthenticationResponse({
				response,
				expectedChallenge: challenge,
				expectedOrigin: this.origin,
				expectedRPID: this.rpID,
				credential: {
					id: response.id,
					publicKey: new Uint8Array(credential.public_key),
					counter: credential.sign_count
				},
				requireUserVerification: true
			});
			if (!verified) throw invalidPasskey();
			counter = authenticationInfo.newCounter;
		} catch {
			throw invalidPasskey();
		}

		const token = randomToken();
		const hash = await tokenHash(token);
		const now = Date.now();
		const [result] = await this.db.batch([
			this.db
				.prepare(
					`INSERT INTO passkey_sessions (token_hash, credential_id, issued_at, expires_at)
				SELECT ?, id, ?, ? FROM passkey_credentials WHERE id = ? AND sign_count = ?`
				)
				.bind(hash, now, now + PASSKEY_SESSION_MAX_AGE * 1000, response.id, credential.sign_count),
			this.db
				.prepare(
					`UPDATE passkey_credentials SET last_used_at = ?, sign_count = ?
				WHERE id = ? AND EXISTS (SELECT 1 FROM passkey_sessions WHERE token_hash = ?)`
				)
				.bind(now, counter, response.id, hash)
		]);
		if (!result.meta.changes) throw invalidPasskey();
		return token;
	}

	async listCredentials() {
		const { results } = await this.db
			.prepare(
				`SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt
			FROM passkey_credentials ORDER BY created_at, id`
			)
			.all<PasskeySummary>();
		return results;
	}

	async removeCredential(credentialId: string, session: PasskeySession) {
		const sessionHash = await this.requireFreshSession(session);
		if (!isCredentialId(credentialId))
			throw new PasskeyError(404, 'credential_not_found', 'Passkey not found');
		const now = Date.now();
		const result = await this.db
			.prepare(
				`DELETE FROM passkey_credentials WHERE id = ?
			AND (SELECT COUNT(*) FROM passkey_credentials) > 1 AND EXISTS (${activeFreshSession})`
			)
			.bind(credentialId, sessionHash, now, now - freshDuration)
			.run();
		if (result.meta.changes) return;
		await this.requireFreshSession(session);
		if (
			!(await this.db
				.prepare('SELECT 1 FROM passkey_credentials WHERE id = ?')
				.bind(credentialId)
				.first())
		) {
			throw new PasskeyError(404, 'credential_not_found', 'Passkey not found');
		}
		throw new PasskeyError(409, 'last_passkey', 'At least one passkey is required');
	}
}
