import { expect, test, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const setupKey = 'local-playwright-test-fixture-token-00001';
const api = '/api/v1/auth/';
const protectedApi = '/api/v1/analysis/runs';
const connectionApi = '/api/v1/market-connection';
const appDirectory = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const wrangler = join(appDirectory, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
let state: string | undefined;
let worker: ChildProcess | undefined;
let port: number;
let origin: string;

test.beforeAll(async () => {
	test.setTimeout(90_000);
	const listener = createServer().listen(0, '127.0.0.1');
	await once(listener, 'listening');
	const address = listener.address();
	if (!address || typeof address === 'string') throw new Error('No loopback address');
	port = address.port;
	origin = 'http://localhost:' + port;
	const closed = once(listener, 'close');
	listener.close();
	await closed;
	state = await mkdtemp(join(tmpdir(), 'trendivis-auth-e2e-'));
	const options = {
		cwd: appDirectory,
		env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }
	};
	const local = ['--local', '--persist-to', state];
	execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'DB', ...local], {
		...options,
		timeout: 60_000
	});
	const child = spawn(
		process.execPath,
		[
			wrangler,
			'dev',
			...local,
			'--ip',
			'127.0.0.1',
			'--port',
			String(port),
			'--var',
			'FIXTURE_MODE:enabled',
			'--var',
			'AUTH_ORIGIN:' + origin,
			'--var',
			'AUTH_SETUP_KEY:' + setupKey,
			'--var',
			'MARKET_DATA_VAULT_KEY:' + randomBytes(32).toString('base64')
		],
		{ ...options, stdio: ['ignore', 'pipe', 'pipe'] }
	);
	worker = child;
	let output = '';
	child.stdout.on('data', (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr.on('data', (chunk: Buffer) => {
		output += chunk.toString();
	});
	await expect
		.poll(
			async () => {
				if (child.exitCode !== null) {
					throw new Error('Local Wrangler exited during startup\n' + output);
				}
				try {
					await fetch(origin + '/favicon.svg');
					return true;
				} catch {
					return false;
				}
			},
			{ timeout: 20_000, message: 'The built Worker listens on ' + origin }
		)
		.toBe(true);
});

test.afterAll(async () => {
	if (worker && worker.exitCode === null && worker.signalCode === null) {
		const stopped = new Promise<void>((resolve) => worker?.once('exit', () => resolve()));
		worker.kill();
		await stopped;
	}
	if (state) await rm(state, { recursive: true, force: true });
});

async function post(page: Page, route: string, data: object) {
	return page.evaluate(
		async ({ url, payload }) => {
			const response = await fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			});
			return { status: response.status, body: await response.json() };
		},
		{ url: api + route, payload: data }
	);
}

test('owner enrolls a backup USB passkey and uses it to sign in', async ({ page }) => {
	const denied = await page.request.get(origin + protectedApi);
	expect(denied.status()).toBe(401);
	expect(denied.headers()['cache-control']).toContain('no-store');
	const alternateHost = await page.request.get('http://127.0.0.1:' + port + protectedApi);
	expect(alternateHost.status()).toBe(403);
	const anonymousConnection = await page.request.post(origin + connectionApi, {
		headers: { origin },
		data: {}
	});
	expect(anonymousConnection.status()).toBe(401);
	await page.goto(origin + '/connections');
	await expect(page).toHaveURL(origin + '/login');
	expect((await post(page, 'setup-options', {})).status).toBe(403);
	expect((await post(page, 'setup-options', { setupKey: setupKey + 'wrong' })).status).toBe(403);
	expect((await post(page, 'add-options', {})).status).toBe(401);

	const cdp = await page.context().newCDPSession(page);
	await cdp.send('WebAuthn.enable');
	const authenticator = {
		protocol: 'ctap2',
		transport: 'internal',
		hasResidentKey: true,
		hasUserVerification: true,
		isUserVerified: true,
		automaticPresenceSimulation: true
	} as const;
	const platform = await cdp.send('WebAuthn.addVirtualAuthenticator', {
		options: authenticator
	});

	await expect(page.getByRole('heading', { name: 'Set up your first passkey' })).toBeVisible();
	await page.getByLabel('One-time setup key').fill(setupKey);
	await page.getByLabel('Passkey name (optional)').fill('Device');
	await page.getByRole('button', { name: 'Register passkey' }).click();
	await expect(page).toHaveURL(origin + '/');
	expect((await page.request.get(origin + protectedApi)).status()).toBe(200);

	const crossOrigin = await page.request.post(origin + api + 'add-options', {
		headers: { origin: 'http://untrusted.invalid' },
		data: {}
	});
	expect(crossOrigin.status()).toBe(403);
	expect((await page.request.post(origin + api + 'add-options', { data: {} })).status()).toBe(403);
	expect((await post(page, 'setup-options', { setupKey })).status).toBe(409);

	await cdp.send('WebAuthn.removeVirtualAuthenticator', platform);
	const usb = await cdp.send('WebAuthn.addVirtualAuthenticator', {
		options: { ...authenticator, transport: 'usb' }
	});
	await page.goto(origin + '/passkeys');
	await expect(page.getByRole('heading', { name: 'Manage passkeys' })).toBeVisible();
	await expect(page.getByText('Device', { exact: true })).toBeVisible();
	await page.getByLabel('Passkey name (optional)').fill('USB security key');
	const [addVerification] = await Promise.all([
		page.waitForRequest(origin + api + 'add-verify'),
		page.getByRole('button', { name: 'Add a passkey' }).click()
	]);
	await expect(page.getByText('USB security key', { exact: true })).toBeVisible();
	const addedPasskey = addVerification.postDataJSON() as { response: { id: string } };
	expect((await post(page, 'add-verify', addedPasskey)).status).toBe(400);
	const { credentials } = await cdp.send('WebAuthn.getCredentials', usb);
	expect(credentials).toHaveLength(1);
	expect(credentials[0].isResidentCredential).toBe(true);

	const session = (await page.context().cookies(origin)).find(
		(cookie) => cookie.name === 'trendivis-local-session'
	);
	expect(session).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page).toHaveURL(origin + '/login');
	expect((await page.request.get(origin + protectedApi)).status()).toBe(401);
	const loggedOutSession = await page.request.get(origin + protectedApi, {
		headers: { cookie: session?.name + '=' + session?.value }
	});
	expect(loggedOutSession.status()).toBe(401);
	await page.goto(origin + '/login');
	await expect(page.getByRole('heading', { name: 'Sign in with a passkey' })).toBeVisible();
	await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
	await expect(page).toHaveURL(origin + '/');
	expect((await page.request.get(origin + protectedApi)).status()).toBe(200);
	await page.goto(origin + '/passkeys');
	await expect(page.getByText('USB security key', { exact: true })).toBeVisible();
	page.once('dialog', (dialog) => dialog.accept());
	await page.getByRole('button', { name: 'Remove Device' }).click();
	await expect(page.getByText('Device', { exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Remove USB security key' })).toBeDisabled();
	expect((await post(page, 'remove', { credentialId: addedPasskey.response.id })).status).toBe(409);

	const foreignConnection = await page.request.post(origin + connectionApi, {
		headers: { origin: 'http://untrusted.invalid' },
		data: {}
	});
	expect(foreignConnection.status()).toBe(403);
	const invalidConnection = await page.request.post(origin + connectionApi, {
		headers: { origin },
		data: {}
	});
	expect(invalidConnection.status()).toBe(400);

	const date = '2026-08-19';
	const testCredential = 'market-connection-test-fixture-key';
	const checkRequest = { action: 'check', provider: 'eodhd', symbol: 'AAPL', from: date, to: date };
	const unconfigured = await page.request.post(origin + connectionApi, {
		headers: { origin },
		data: checkRequest
	});
	expect(unconfigured.status()).toBe(409);

	await page.goto(origin + '/connections');
	await expect(page.getByRole('heading', { name: 'Market data connection' })).toBeVisible();
	await page.getByLabel('Data provider').selectOption('eodhd');
	const apiKey = page.getByLabel('API key');
	await apiKey.fill(testCredential);
	const [saved] = await Promise.all([
		page.waitForResponse(origin + connectionApi),
		page.getByRole('button', { name: 'Save API key' }).click()
	]);
	expect(saved.status()).toBe(200);
	await expect(page.getByRole('status')).toHaveText('API key saved.');
	await expect(apiKey).toHaveValue('');

	await page.reload();
	await page.getByLabel('Data provider').selectOption('eodhd');
	await expect(apiKey).toHaveValue('');
	expect(await page.content()).not.toContain(testCredential);

	await page.route(origin + connectionApi, (route) => {
		if (route.request().postDataJSON().action !== 'check') return route.abort();
		return route.fulfill({
			json: {
				provider: 'eodhd',
				symbol: 'AAPL',
				currency: 'USD',
				requests: 2,
				bars: 1,
				firstSession: date,
				lastSession: date,
				lastObservedAt: date + 'T23:00:00Z',
				rawVolumeBars: 0
			}
		});
	});
	await page.getByLabel('Symbol').fill('AAPL');
	await page.getByLabel('Start date').fill(date);
	const [connection] = await Promise.all([
		page.waitForRequest(origin + connectionApi),
		page.getByRole('button', { name: 'Check connection' }).click()
	]);
	expect(connection.method()).toBe('POST');
	expect(connection.postDataJSON()).toEqual(checkRequest);
	await expect(page.getByText('Connection check complete')).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Check result' })).toBeVisible();
	await expect(apiKey).toHaveValue('');
	await page.unroute(origin + connectionApi);

	const removed = await page.request.post(origin + connectionApi, {
		headers: { origin },
		data: { action: 'remove', provider: 'eodhd' }
	});
	expect(removed.status()).toBe(200);
	expect(
		(
			await page.request.post(origin + connectionApi, { headers: { origin }, data: checkRequest })
		).status()
	).toBe(409);
});
