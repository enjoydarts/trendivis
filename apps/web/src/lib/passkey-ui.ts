import { resolve } from '$app/paths';
import type { Locale } from './ui.ts';

export const passkeyMessages = {
	en: {
		signIn: 'Sign in with a passkey',
		signOut: 'Sign out',
		setup: 'Set up your first passkey',
		setupDescription:
			'Enter your one-time setup key to register a passkey or a FIDO2 security key.',
		setupUnavailable: 'A one-time setup key must be configured before you can register a passkey.',
		signInDescription: 'Use a registered passkey or a FIDO2 security key such as a YubiKey.',
		noAccess:
			'If your usual passkey is unavailable, use a registered backup. If you cannot access any registered passkey, you’ll need to restore access to one before you can sign in.',
		setupKey: 'One-time setup key',
		label: 'Passkey name (optional)',
		register: 'Register passkey',
		manage: 'Manage passkeys',
		registered: 'Registered passkeys',
		passkey: 'Passkey',
		add: 'Add a passkey',
		addDescription: 'Register a backup passkey or a FIDO2 security key such as a YubiKey.',
		remove: 'Remove',
		removePasskey: (label: string) => `Remove ${label}`,
		confirmRemove: (label: string) => `Remove “${label}” from Trendivis?`,
		lastPasskey: 'Keep at least one registered passkey.',
		refresh: 'Verify with a passkey',
		refreshDescription: 'Verify with a registered passkey before adding or removing passkeys.',
		waiting: 'Complete the request in your browser…',
		removing: 'Removing passkey…',
		signingOut: 'Signing out…',
		added: 'Passkey added.',
		removed: 'Passkey removed.',
		verified: 'Identity verified.',
		unavailable: 'Passkeys require a current browser and a secure connection.',
		notCompleted: 'The passkey request did not complete. Try again and follow the browser prompts.',
		failed: 'The request could not be completed. Try again.',
		invalidKey: 'Check your one-time setup key and try again.',
		reauthenticate: 'Verify with a registered passkey and try again.',
		alreadyRegistered: 'This passkey is already registered.'
	},
	ja: {
		signIn: 'パスキーでログイン',
		signOut: 'ログアウト',
		setup: '最初のパスキーを設定',
		setupDescription: '初回設定キーを入力し、パスキーまたは FIDO2 セキュリティキーを登録します。',
		setupUnavailable: 'パスキーを登録するには、事前に初回設定キーを構成してください。',
		signInDescription:
			'登録済みのパスキー、または YubiKey などの FIDO2 セキュリティキーを使用します。',
		noAccess:
			'普段のパスキーが使えない場合は、登録済みの予備キーを使用してください。すべてのパスキーが使えない場合は、いずれかのパスキーへのアクセスを復旧するとログインできます。',
		setupKey: '初回設定キー',
		label: 'パスキーの名前（任意）',
		register: 'パスキーを登録',
		manage: 'パスキーの管理',
		registered: '登録済みのパスキー',
		passkey: 'パスキー',
		add: 'パスキーを追加',
		addDescription: '予備のパスキーや YubiKey などの FIDO2 セキュリティキーを登録できます。',
		remove: '削除',
		removePasskey: (label: string) => `${label}を削除`,
		confirmRemove: (label: string) => `「${label}」を Trendivis から削除しますか？`,
		lastPasskey: 'パスキーは最低 1 個必要です。',
		refresh: 'パスキーで本人確認',
		refreshDescription:
			'パスキーを追加・削除するには、登録済みのパスキーで本人確認を行ってください。',
		waiting: 'ブラウザーの案内に従って操作してください…',
		removing: 'パスキーを削除しています…',
		signingOut: 'ログアウトしています…',
		added: 'パスキーを追加しました。',
		removed: 'パスキーを削除しました。',
		verified: '本人確認が完了しました。',
		unavailable: 'パスキーを使用するには、最新版のブラウザーと安全な接続が必要です。',
		notCompleted:
			'パスキーの操作が完了しませんでした。もう一度ブラウザーの案内に従って操作してください。',
		failed: '操作を完了できませんでした。もう一度お試しください。',
		invalidKey: '初回設定キーを確認して、もう一度お試しください。',
		reauthenticate: '登録済みのパスキーで本人確認を行い、もう一度お試しください。',
		alreadyRegistered: 'このパスキーは登録済みです。'
	}
};

type AuthAction =
	| 'setup-options'
	| 'setup-verify'
	| 'login-options'
	| 'login-verify'
	| 'add-options'
	| 'add-verify'
	| 'remove'
	| 'logout';

class PasskeyError extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}

async function postAuth<T>(action: AuthAction, body: object): Promise<T> {
	const response = await fetch(resolve('/api/v1/auth/[action]', { action }), {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	if (!response.ok) {
		const payload = (await response.json().catch(() => null)) as {
			error?: { code?: string };
		} | null;
		throw new PasskeyError(payload?.error?.code ?? 'request_failed');
	}
	return response.json();
}

function requirePasskeys() {
	if (
		!globalThis.isSecureContext ||
		typeof PublicKeyCredential === 'undefined' ||
		!PublicKeyCredential.parseCreationOptionsFromJSON ||
		!PublicKeyCredential.parseRequestOptionsFromJSON ||
		!PublicKeyCredential.prototype.toJSON
	) {
		throw new PasskeyError('browser_unavailable');
	}
}

function serializePasskey(credential: Credential | null): object {
	if (!(credential instanceof PublicKeyCredential)) throw new PasskeyError('browser_incomplete');
	return credential.toJSON();
}

export async function registerPasskey(label: string, setupKey?: string): Promise<void> {
	requirePasskeys();
	const isSetup = setupKey !== undefined;
	const fields = isSetup ? { setupKey } : {};
	const options = await postAuth<PublicKeyCredentialCreationOptionsJSON>(
		isSetup ? 'setup-options' : 'add-options',
		fields
	);
	const credential = await navigator.credentials.create({
		publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options)
	});
	await postAuth(isSetup ? 'setup-verify' : 'add-verify', {
		...fields,
		label,
		response: serializePasskey(credential)
	});
}

export async function signInWithPasskey(): Promise<void> {
	requirePasskeys();
	const options = await postAuth<PublicKeyCredentialRequestOptionsJSON>('login-options', {});
	const credential = await navigator.credentials.get({
		publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options)
	});
	await postAuth('login-verify', { response: serializePasskey(credential) });
}

export async function removePasskey(credentialId: string): Promise<void> {
	await postAuth('remove', { credentialId });
}

export async function signOut(): Promise<void> {
	await postAuth('logout', {});
}

export function passkeyErrorMessage(error: unknown, locale: Locale): string {
	const t = passkeyMessages[locale];
	if (error instanceof DOMException) {
		if (error.name === 'InvalidStateError') return t.alreadyRegistered;
		return t.notCompleted;
	}
	if (error instanceof PasskeyError) {
		switch (error.code) {
			case 'browser_unavailable':
				return t.unavailable;
			case 'browser_incomplete':
				return t.notCompleted;
			case 'invalid_setup_key':
				return t.invalidKey;
			case 'setup_unavailable':
				return t.setupUnavailable;
			case 'fresh_passkey_required':
				return t.reauthenticate;
			case 'existing_passkey':
				return t.alreadyRegistered;
			case 'invalid_flow':
			case 'invalid_passkey':
				return t.notCompleted;
			case 'last_passkey':
				return t.lastPasskey;
		}
	}
	return t.failed;
}
