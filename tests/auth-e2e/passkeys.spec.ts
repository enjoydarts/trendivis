import { expect, request, test, type Page } from '@playwright/test';
import type { Bar, Instrument } from '@trendivis/contracts';
import type { V03Candidate, V03Score } from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from '../../apps/web/node_modules/wrangler/wrangler-dist/cli.js';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import {
	MarketImportStore,
	type MarketImportSummary
} from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { PrivateAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import { PrivateWatchlistSchedule } from '../../apps/web/src/lib/server/v03/watchlist-schedule.ts';
import { WatchlistAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';

const setupKey = 'local-playwright-test-fixture-token-00001';
const analysisWorkerKey = randomBytes(32).toString('base64url');
const api = '/api/v1/auth/';
const protectedApi = '/api/v1/analysis/runs';
const connectionApi = '/api/v1/market-connection';
const importApi = '/api/v1/market-import';
const splitApi = '/api/v1/market-splits';
const importedSymbol = 'eodhd:US:AAPL';
const scheduledSymbol = '706A0';
const topixId = 'jquants:TOPIX';
const chartPath = '/market-data/' + importedSymbol;
const indexPath = '/market-data/eodhd:INDX:SOX';
const analysisPath = '/market-data/jquants:99990/analysis-input?session=2026-08-20';
const firstSession = '2026-08-19';
const lastSession = '2026-08-20';
const observedAt = '2026-08-21T00:00:00.000Z';
const appDirectory = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const wrangler = join(appDirectory, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const migrationsDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));
let state: string | undefined;
let worker: ChildProcess | undefined;
let port: number;
let origin: string;
let importedHistory: MarketImportSummary;
let completedAnalysisRun: string;
let failedAnalysisRun: string;

async function seedScheduledHistory({ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket }) {
	const sourceObservedAt = lastSession + 'T08:10:00.000Z';
	const now = () => Date.parse(sourceObservedAt);
	const scans = new MarketDailyScanStore(DB, { now });
	const pages = new MarketJQuantsPageStore(DB, HISTORY, { now });
	const job = await scans.ensure({ provider: 'jquants', exchange: 'JP', sessionDate: lastSession });
	const lease = await scans.claim(job.id);
	if (!lease) throw new Error('Could not claim the synthetic JP scan');
	const { leaseToken } = lease;
	const scope = {
		jobId: job.id,
		sessionDate: lastSession,
		leaseToken,
		observedAt: sourceObservedAt,
		cursor: null,
		nextCursor: null
	};
	const master = await scans.next(job.id, leaseToken);
	if (master?.symbol !== '@master') throw new Error('Missing synthetic JP master work');
	await pages.savePage({
		...scope,
		phase: 'master',
		items: [
			{
				code: scheduledSymbol,
				instrument: {
					id: 'jquants:' + scheduledSymbol,
					provider: 'jquants',
					symbol: scheduledSymbol,
					name: 'Synthetic JP Daily Scan',
					market: 'JP',
					mic: 'XTKS',
					currency: 'JPY',
					timezone: 'Asia/Tokyo',
					asset: 'stock'
				}
			}
		]
	});
	await scans.checkpoint(job.id, leaseToken, master, null);
	const prices = await scans.next(job.id, leaseToken);
	if (prices?.symbol !== '@prices') throw new Error('Missing synthetic JP price work');
	await pages.savePage({
		...scope,
		phase: 'prices',
		skipped: 0,
		items: [
			{
				code: scheduledSymbol,
				bar: {
					session: lastSession,
					open: 150,
					high: 175,
					low: 145,
					close: 160,
					volume: 1000,
					volumeBasis: 'raw',
					adjustedClose: null,
					adjustment: { kind: 'none', factor: 1 },
					basis: 'raw',
					revision: 'synthetic-jp-scan',
					availableAt: sourceObservedAt
				}
			}
		]
	});
	const finished = await scans.checkpoint(job.id, leaseToken, prices, null);
	if (finished?.status !== 'complete') throw new Error('Synthetic JP scan did not complete');
	const schedule = await new PrivateWatchlistSchedule(DB, HISTORY, { now }).ensure(lastSession);
	if (schedule?.status !== 'waiting') throw new Error('Synthetic analysis schedule did not start');
}

async function seedCompletedAnalysis(
	{ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket },
	instrument: Instrument,
	benchmark: Instrument
) {
	const { batch } = new PrivateAnalysisWorkspace(DB, HISTORY);
	const featureVersion = 'browser-test';
	const strategyVersion = 'browser-test';
	const run = await batch.enqueue({
		market: 'JP',
		sessionDate: lastSession,
		inputManifestHash: 'e'.repeat(64),
		inputCutoffAt: observedAt,
		eligibleInstrumentIds: [instrument.id],
		featureVersion,
		strategyVersion
	});
	const lease = await batch.claim(run.runKey);
	if (!lease) throw new Error('Could not claim the synthetic private analysis');
	const finished = await batch.finish(run.runKey, lease.leaseToken, {
		completedInstrumentIds: [instrument.id],
		candidateCount: 0,
		result: {
			instrument,
			benchmark,
			historyKey: 'synthetic-private-history',
			partitions: [],
			analysis: {
				market: 'JP',
				session: lastSession,
				strategy_version: strategyVersion,
				rankings: [],
				events: [],
				instruments: [
					{
						instrument_id: instrument.id,
						eligibility: { status: 'eligible', reason: null, median_turnover: 150_000_000 },
						snapshot: {
							instrument_id: instrument.id,
							market: 'JP',
							session: lastSession,
							available_at: observedAt,
							feature_version: featureVersion,
							input_revision: 'synthetic-private-revision',
							price_basis: 'split_adjusted',
							features: { sma_20: 97.32, rsi_14: 61.5, macd_line: 0.37 },
							validity: { sma_20: true, rsi_14: true, macd_line: true },
							unavailable_reasons: {},
							quality_flags: []
						},
						scores: {
							bull: {
								status: 'scored',
								score: 70,
								grade: 'B',
								groups: { trend: 20, momentum: 16, volume: 10, structure: 14, relative: 10 },
								penalty: 0,
								missing: []
							},
							bear: {
								status: 'unscorable',
								score: null,
								grade: null,
								groups: null,
								penalty: null,
								missing: ['rvol_20']
							}
						},
						candidate: null,
						ranks: { relative_strength_percentile: null, momentum_percentile: null }
					}
				]
			}
		}
	});
	if (finished?.status !== 'complete')
		throw new Error('Synthetic private analysis did not complete');
	return run.runKey;
}

async function seedWatchlistRanking(
	{ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket },
	instruments: [Instrument, Instrument],
	benchmark: Instrument
) {
	const { batch } = new WatchlistAnalysisWorkspace(DB, HISTORY);
	const eligibleInstrumentIds = instruments.map(({ id }) => id);
	const batchInput = {
		market: 'JP',
		sessionDate: firstSession,
		inputManifestHash: 'a'.repeat(64),
		inputCutoffAt: observedAt,
		eligibleInstrumentIds,
		featureVersion: 'browser-test',
		strategyVersion: 'browser-test'
	} as const;
	const run = await batch.enqueue(batchInput);
	const lease = await batch.claim(run.runKey);
	if (!lease) throw new Error('Could not claim the synthetic watchlist ranking');
	const ranking = {
		market: 'JP',
		session: firstSession,
		event_ids: [],
		strategy_ids: [],
		research_eligible: false
	} as const;
	const instrumentId = instruments[0].id;
	const eventId = 'synthetic-watchlist-breakout';
	const inputRevision = `sha256:${'3'.repeat(64)}`;
	const snapshotAt = firstSession + 'T08:30:00.000Z';
	const candidate: V03Candidate = {
		...ranking,
		instrument_id: instrumentId,
		direction: 'bull',
		score: 83,
		grade: 'A',
		event_ids: [eventId],
		strategy_ids: ['breakout_20'],
		research_eligible: true
	};
	const bullishScore: V03Score = {
		status: 'scored',
		score: 83,
		grade: 'A',
		groups: { trend: 25, momentum: 18, volume: 17, structure: 11, relative: 12 },
		penalty: 0,
		missing: []
	};
	const completed = await batch.finish(run.runKey, lease.leaseToken, {
		completedInstrumentIds: eligibleInstrumentIds,
		candidateCount: 2,
		result: {
			instruments,
			benchmark,
			requestedInstrumentIds: [...eligibleInstrumentIds, 'jquants:' + scheduledSymbol],
			exclusions: [
				{ instrumentId: 'jquants:' + scheduledSymbol, reason: 'confirmed_history_short' }
			],
			historyKey: 'synthetic-watchlist-history',
			partitions: [],
			analysis: {
				market: 'JP',
				session: firstSession,
				strategy_version: batchInput.strategyVersion,
				instruments: [
					{
						instrument_id: instrumentId,
						eligibility: { status: 'eligible', reason: null, median_turnover: 150_000_000 },
						snapshot: {
							instrument_id: instrumentId,
							market: 'JP',
							session: firstSession,
							available_at: snapshotAt,
							feature_version: batchInput.featureVersion,
							input_revision: inputRevision,
							price_basis: 'split_adjusted',
							features: { atr_pct: 2.1 },
							validity: { atr_pct: true },
							unavailable_reasons: {},
							quality_flags: []
						},
						scores: {
							bull: bullishScore,
							bear: {
								status: 'unscorable',
								score: null,
								grade: null,
								groups: null,
								penalty: null,
								missing: ['rvol_20']
							}
						},
						candidate,
						ranks: { relative_strength_percentile: null, momentum_percentile: null }
					}
				],
				events: [
					{
						event_id: eventId,
						instrument_id: instrumentId,
						strategy_id: 'breakout_20',
						strategy_version: batchInput.strategyVersion,
						engine_version: batchInput.featureVersion,
						data_revision: inputRevision,
						event_date: firstSession,
						observed_date: firstSession,
						observed_at: snapshotAt,
						direction: 'bull',
						score: 83,
						quality_flags: [],
						evidence_ids: []
					}
				],
				rankings: [
					{ ...candidate, rank: 1 },
					{
						...ranking,
						event_ids: [],
						strategy_ids: [],
						rank: 2,
						instrument_id: instruments[1].id,
						direction: 'bear',
						score: 71,
						grade: 'B'
					}
				]
			}
		}
	});
	if (completed?.status !== 'complete')
		throw new Error('Synthetic watchlist ranking did not complete');
	const newer = await batch.enqueue({
		...batchInput,
		sessionDate: lastSession,
		inputManifestHash: 'b'.repeat(64)
	});
	const newerLease = await batch.claim(newer.runKey);
	if (!newerLease) throw new Error('Could not claim the newer synthetic watchlist run');
	await batch.fail(newer.runKey, newerLease.leaseToken, 'synthetic watchlist worker error');
}

async function seedImportedHistory(configPath: string, directory: string) {
	const proxy = await getPlatformProxy<{ DB: D1Database; HISTORY: R2Bucket }>({
		configPath,
		envFiles: [],
		persist: { path: join(directory, 'v3') },
		remoteBindings: false
	});
	try {
		await seedScheduledHistory(proxy.env);
		const store = new MarketImportStore(proxy.env.DB, proxy.env.HISTORY);
		const stock: Instrument = {
			id: importedSymbol,
			provider: 'eodhd',
			symbol: 'AAPL',
			name: 'Apple Inc.',
			market: 'US',
			mic: 'XNAS',
			currency: 'USD',
			timezone: 'America/New_York',
			asset: 'stock'
		};
		const bars: Bar[] = [firstSession, lastSession].map((session, index) => ({
			session,
			open: 100 + index,
			high: 110 + index,
			low: 98 + index,
			close: index === 0 ? 101.24 : 107.51,
			volume: 4_100 + index,
			adjustedClose: null,
			availableAt: observedAt,
			basis: 'raw',
			revision: 'browser-test-' + index
		}));
		await store.save({
			instrument: {
				...stock,
				id: 'eodhd:INDX:SOX',
				symbol: 'SOX.INDX',
				name: 'PHLX Semiconductor',
				mic: 'XXXX',
				asset: 'index'
			},
			bars: bars.map((bar) => ({ ...bar, volume: null })),
			from: firstSession,
			to: lastSession,
			requests: 2,
			observedAt
		});
		const japan = exchangeSessions('JP', '2025-01-01', lastSession)?.slice(-302);
		if (!japan?.length) throw new Error('Missing synthetic analysis schedule');
		const jpStock: Instrument = {
			id: 'jquants:99990',
			provider: 'jquants',
			symbol: '99990',
			name: 'Synthetic JP Analysis',
			market: 'JP',
			mic: 'XTKS',
			currency: 'JPY',
			timezone: 'Asia/Tokyo',
			asset: 'stock'
		};
		const japanBars: Bar[] = japan.map(({ date }, index) => {
			const { open, high, low, close, volume } = bars[0];
			const splitIndex = japan.length - 50;
			const factor = index >= splitIndex ? 0.5 : 1;
			return {
				...bars[0],
				session: date,
				open: open * factor,
				high: high * factor,
				low: low * factor,
				close: close * factor,
				volume: volume === null ? null : volume / factor,
				adjustment:
					index === splitIndex ? { factor: 0.5, kind: 'split' } : { factor: 1, kind: 'none' }
			};
		});
		await store.save({
			instrument: jpStock,
			bars: japanBars,
			from: japan[0].date,
			to: lastSession,
			requests: 2,
			observedAt
		});
		const peer: Instrument = {
			...jpStock,
			id: 'jquants:99880',
			symbol: '99880',
			name: 'Synthetic JP Peer'
		};
		await store.save({
			instrument: peer,
			bars: japanBars,
			from: japan[0].date,
			to: lastSession,
			requests: 2,
			observedAt
		});
		const topix: Instrument = {
			...jpStock,
			id: topixId,
			symbol: 'TOPIX',
			name: 'TOPIX',
			asset: 'index'
		};
		await store.save({
			instrument: topix,
			bars: japan.slice(1).map(({ date }) => ({ ...bars[0], session: date, volume: null })),
			from: japan[1].date,
			to: lastSession,
			requests: 1,
			observedAt
		});
		completedAnalysisRun = await seedCompletedAnalysis(proxy.env, jpStock, topix);
		await seedWatchlistRanking(proxy.env, [jpStock, peer], topix);
		const { batch } = new PrivateAnalysisWorkspace(proxy.env.DB, proxy.env.HISTORY);
		const offered = await batch.enqueue({
			market: 'JP',
			sessionDate: lastSession,
			inputManifestHash: 'f'.repeat(64),
			inputCutoffAt: observedAt,
			eligibleInstrumentIds: [jpStock.id],
			featureVersion: 'browser-test',
			strategyVersion: 'browser-test'
		});
		const lease = await batch.claim(offered.runKey);
		if (!lease) throw new Error('Could not claim the retry fixture');
		const failed = await batch.fail(offered.runKey, lease.leaseToken, 'synthetic worker error');
		if (!failed?.retryAfterAt) throw new Error('Synthetic analysis did not become retryable');
		failedAnalysisRun = failed.runKey;
		return await store.save({
			instrument: stock,
			bars,
			from: firstSession,
			to: lastSession,
			requests: 2,
			observedAt
		});
	} finally {
		await proxy.dispose();
	}
}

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
	const configPath = join(state, 'wrangler.json');
	const assets = join(appDirectory, '.svelte-kit', 'cloudflare');
	await writeFile(
		configPath,
		JSON.stringify({
			name: 'trendivis-auth-e2e',
			main: join(assets, '_worker.js'),
			compatibility_date: '2026-11-01',
			send_metrics: false,
			assets: { binding: 'ASSETS', directory: assets },
			d1_databases: [
				{
					binding: 'DB',
					database_name: 'trendivis-auth-e2e',
					database_id: '00000000-0000-4000-8000-000000000001',
					migrations_dir: migrationsDirectory,
					remote: false
				}
			],
			r2_buckets: [{ binding: 'HISTORY', bucket_name: 'trendivis-auth-e2e', remote: false }]
		})
	);
	const options = {
		cwd: state,
		env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }
	};
	const local = ['--config', configPath, '--local', '--persist-to', state];
	execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'DB', ...local], {
		...options,
		timeout: 60_000
	});
	importedHistory = await seedImportedHistory(configPath, state);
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
			'ANALYSIS_WORKER_KEY:' + analysisWorkerKey,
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
	const anonymousImport = await page.request.post(origin + importApi, {
		headers: { origin },
		data: {}
	});
	expect(anonymousImport.status()).toBe(401);
	const anonymousSplit = await page.request.post(origin + splitApi, {
		headers: { origin },
		data: {}
	});
	expect(anonymousSplit.status()).toBe(401);
	for (const path of [
		'/market-data',
		'/market-data/watchlist',
		'/market-data/budget',
		chartPath,
		indexPath,
		analysisPath
	]) {
		const response = await page.request.get(origin + path, { maxRedirects: 0 });
		expect(response.status()).toBe(303);
		expect(response.headers()['location']).toBe('/login');
		expect(response.headers()['cache-control']).toContain('no-store');
	}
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

	await test.step('manage US stocks and indices in the owner watchlist', async () => {
		await page.goto(origin + '/market-data');
		await page.getByRole('link', { name: 'Watchlist' }).click();
		await expect(page.getByRole('heading', { name: 'Watchlist' })).toBeVisible();
		await page.getByLabel('Market and provider').selectOption('eodhd');
		await page
			.getByRole('textbox', { name: 'Symbols', exact: true })
			.fill('SOX.INDX, AAPL.US, AAPL');
		await page.getByRole('button', { name: 'Add symbols' }).click();
		await expect(page.getByRole('status')).toHaveText('Added 2 symbols.');
		const index = page.getByRole('row', { name: /SOX\.INDX/ });
		await index.getByRole('button', { name: /Pause/ }).click();
		await expect(index.getByText('Paused', { exact: true })).toBeVisible();
		await index.getByRole('button', { name: /Resume/ }).click();
		await expect(index.getByText('Active', { exact: true })).toBeVisible();
		await index.getByRole('button', { name: /Remove/ }).click();
		await expect(index).toHaveCount(0);
	});

	await test.step('prepare a scope of Japanese watchlist symbols and queue its analysis', async () => {
		await page.goto(origin + '/market-data/watchlist');
		await page.getByLabel('Market and provider').selectOption('jquants');
		await page.getByRole('textbox', { name: 'Symbols', exact: true }).fill('99990, 99880, 706A0');
		await page.getByRole('button', { name: 'Add symbols' }).click();
		await expect(page.getByRole('status')).toHaveText('Added 3 symbols.');
		await page.getByRole('link', { name: 'Private watchlist analysis' }).click();
		const schedule = page.getByRole('region', { name: 'Scheduled analysis' });
		await expect(schedule.getByRole('status')).toHaveText('Waiting to prepare');
		await expect(schedule.getByText(lastSession, { exact: true })).toBeVisible();
		const preparation = page.getByRole('region', { name: 'Preparation' });
		await preparation.getByLabel('Trading date', { exact: true }).fill(lastSession);
		await preparation.getByRole('button', { name: 'Prepare watchlist data' }).click();
		await expect(preparation.getByRole('status')).toHaveText('Preparing');
		await page.reload();
		for (const step of ['TOPIX', 'first symbol', 'second symbol', 'third symbol']) {
			await test.step('Advance ' + step, async () => {
				await preparation.getByRole('button', { name: 'Advance preparation' }).click();
			});
		}
		await expect(preparation.getByRole('status')).toHaveText('Ready');
		const excluded = preparation.getByRole('row', { name: /706A0/ });
		await expect(excluded).toContainText('Confirmed history');
		await preparation.getByRole('button', { name: 'Queue analysis' }).click();
		const run = new URL(page.url()).searchParams.get('run');
		expect(run).toMatch(/^[a-f0-9]{64}$/);
		const mismatched = new URL(page.url());
		mismatched.searchParams.set('run', completedAnalysisRun);
		expect((await page.request.get(mismatched.toString())).status()).toBe(404);
		await expect(page.getByRole('region', { name: 'Analysis run' }).getByRole('status')).toHaveText(
			'Queued'
		);
		await page.goto(origin + '/market-data/watchlist/analysis');
		await expect(preparation.getByRole('status')).toHaveText('Ready');
		await expect(page.getByLabel('Local worker command')).toHaveValue(
			'pnpm analysis:private --run ' + run
		);
	});

	await test.step('filter a stale private watchlist publication without renumbering ranks', async () => {
		const ranking = page.getByRole('region', { name: 'Published watchlist ranking' });
		await expect(ranking.getByText('Stale', { exact: true })).toBeVisible();
		await expect(ranking.getByText('TOPIX', { exact: true })).toBeVisible();
		await expect(ranking.getByRole('row', { name: /99990/ })).toBeVisible();
		await ranking.getByLabel('Direction').selectOption('bear');
		await ranking.getByRole('button', { name: 'Apply filter' }).click();
		await expect(ranking.getByRole('row', { name: /99990/ })).toHaveCount(0);
		const bearish = ranking.getByRole('row', { name: /99880/ });
		await expect(bearish.getByRole('cell', { name: '2', exact: true })).toBeVisible();
		await expect(bearish).toContainText('Bearish');
		const date = ranking.getByLabel('Ranking trading date');
		await date.fill(lastSession);
		await ranking.getByRole('button', { name: 'Apply filter' }).click();
		await expect(
			ranking.getByText('No watchlist ranking was published for ' + lastSession + '.')
		).toBeVisible();
		await expect(page.getByRole('region', { name: 'Analysis run' })).toBeVisible();
		await date.fill(firstSession);
		await ranking.getByRole('button', { name: 'Apply filter' }).click();
		await expect(bearish.getByRole('cell', { name: '2', exact: true })).toBeVisible();
	});

	await test.step('claim the queued watchlist with machine authentication only', async () => {
		const claimPath = '/api/v1/private-analysis/worker/claim-next';
		const runKey = new URL(page.url()).searchParams.get('run');
		expect(runKey).toMatch(/^[a-f0-9]{64}$/);

		const ownerOnly = await page.request.post(origin + claimPath, {
			headers: { origin },
			data: {}
		});
		expect(ownerOnly.status()).toBe(401);

		const machine = await request.newContext({ baseURL: origin });
		try {
			const authorization = 'Bearer ' + analysisWorkerKey;
			const wrongOrigin = await machine.post(claimPath, {
				headers: { authorization, origin: 'https://untrusted.invalid' },
				data: {}
			});
			expect(wrongOrigin.status()).toBe(403);
			const wrongKey = await machine.post(claimPath, {
				headers: { authorization: 'Bearer ' + randomBytes(32).toString('base64url') },
				data: {}
			});
			expect(wrongKey.status()).toBe(401);

			const claim = await machine.post(claimPath, { headers: { authorization }, data: {} });
			expect(claim.status()).toBe(200);
			expect(claim.headers()['cache-control']).toContain('no-store');
			expect(await claim.json()).toMatchObject({
				run: {
					runKey,
					status: 'active',
					eligibleInstrumentIds: ['jquants:99880', 'jquants:99990']
				},
				leaseToken: expect.any(String)
			});
			const idle = await machine.post(claimPath, { headers: { authorization }, data: {} });
			expect(idle.status()).toBe(204);
		} finally {
			await machine.dispose();
		}
	});

	await test.step('enable offline research, review a pinned candidate, and keep its audit after disabling it', async () => {
		await page.goto(origin + '/market-data/watchlist/analysis?date=' + firstSession);
		const research = page.getByRole('region', { name: 'Offline mock research' });
		const ranking = page.getByRole('region', { name: 'Published watchlist ranking' });
		const setting = research.getByLabel('Enable offline mock reviews');
		const generate = ranking.getByRole('button', { name: 'Generate mock review for 99990' });
		await expect(setting).not.toBeChecked();
		await expect(generate).toHaveCount(0);
		await setting.check();
		await research.getByLabel('Monthly review limit').fill('12');
		await research.getByRole('button', { name: 'Save research settings' }).click();
		await expect(setting).toBeChecked();
		await expect(research.getByLabel('Monthly review limit')).toHaveValue('12');
		await expect(
			ranking.getByRole('button', { name: 'Generate mock review for 99880' })
		).toHaveCount(0);
		const reviewAction = (date: string) =>
			`${origin}/market-data/watchlist/analysis?/researchReview&date=${date}`;
		const formOptions = { headers: { origin, accept: 'text/html' }, maxRedirects: 0 };
		const forged = { runKey: completedAnalysisRun, instrumentId: 'jquants:99990' };
		const spoof = await page.request.post(reviewAction(firstSession), {
			...formOptions,
			form: forged
		});
		expect(spoof.status()).toBe(404);
		const foreign = await page.request.post(reviewAction(firstSession), {
			...formOptions,
			headers: { ...formOptions.headers, origin: 'https://untrusted.invalid' },
			form: forged
		});
		expect(foreign.status()).toBe(403);
		const anonymous = await request.newContext();
		try {
			const denied = await anonymous.post(reviewAction(firstSession), {
				...formOptions,
				form: forged
			});
			expect(denied.status()).toBe(303);
			expect(denied.headers().location).toMatch(/^\/login/);
		} finally {
			await anonymous.dispose();
		}
		const [reviewRequest] = await Promise.all([
			page.waitForRequest(
				(req) => req.method() === 'POST' && req.url().includes('?/researchReview')
			),
			generate.click()
		]);
		expect(Array.from(new URLSearchParams(reviewRequest.postData() ?? '').keys()).sort()).toEqual([
			'instrumentId',
			'runKey'
		]);
		const pinned = new URL(page.url());
		expect(pinned.searchParams.get('research')).toBe('jquants:99990');
		expect(pinned.searchParams.get('researchRun')).toMatch(/^[a-f0-9]{64}$/);
		expect(pinned.searchParams.get('date')).toBe(firstSession);
		const report = research.getByRole('article', { name: 'Mock review · 99990' });
		await expect(report.getByText(/Score components were/)).toBeVisible();
		await report.getByText('Cited evidence', { exact: true }).click();
		await expect(report.getByText('feature:atr_pct', { exact: true })).toBeVisible();

		const archived = new URL(pinned);
		archived.searchParams.set('date', lastSession);
		await page.goto(archived.toString());
		await expect(
			ranking.getByText('No watchlist ranking was published for ' + lastSession + '.')
		).toBeVisible();
		await expect(report.getByText(/Score components were/)).toBeVisible();
		await expect(
			report.getByText('This review belongs to a different saved ranking.')
		).toBeVisible();
		await report.getByText('Review details', { exact: true }).click();
		const savedRun = pinned.searchParams.get('researchRun') ?? '';
		await expect(report.getByText(savedRun, { exact: true })).toBeVisible();
		const archivedSubmit = await page.request.post(reviewAction(lastSession), {
			...formOptions,
			form: { runKey: savedRun, instrumentId: 'jquants:99990' }
		});
		expect(archivedSubmit.status()).toBe(303);
		const archivedLocation = new URL(archivedSubmit.headers().location, origin);
		expect(archivedLocation.searchParams.get('researchRun')).toBe(savedRun);
		expect(archivedLocation.searchParams.get('date')).toBe(lastSession);
		await page.goto(pinned.toString());

		await page.getByRole('button', { name: '日本語' }).click();
		const japanese = page.getByRole('region', { name: 'オフラインの模擬リサーチ' });
		await expect(japanese.getByText(/スコア内訳は/)).toBeVisible();
		await page.getByRole('button', { name: 'English' }).click();
		await setting.uncheck();
		await research.getByRole('button', { name: 'Save research settings' }).click();
		await expect(setting).not.toBeChecked();
		await expect(report.getByText(/Score components were/)).toBeVisible();
		await expect(ranking.getByRole('link', { name: 'View mock review for 99990' })).toBeVisible();
		await expect(generate).toHaveCount(0);
	});

	await test.step('inspect hypothetical horizons and advance saved outcomes with the owner session', async () => {
		const pinned = new URL(page.url());
		const runKey = pinned.searchParams.get('researchRun') ?? '';
		expect(runKey).toMatch(/^[a-f0-9]{64}$/);
		const outcomes = page.getByRole('region', { name: 'Hypothetical signal outcomes' });
		await outcomes.getByText(/99990.*20-session breakout.*Bullish/).click();
		const table = outcomes.getByRole('table');
		await expect(table.getByRole('columnheader', { name: 'Entry session' })).toBeVisible();
		await expect(outcomes.getByText('Signal date', { exact: true })).toBeVisible();
		await expect(outcomes.getByText('Observation date', { exact: true })).toBeVisible();
		for (const label of ['1 session', '5 sessions', '20 sessions', '60 sessions']) {
			await expect(table.getByRole('rowheader', { name: label, exact: true })).toBeVisible();
		}
		await expect(table.getByRole('cell', { name: /^Pending/ }).first()).toBeVisible();

		const action = `${origin}/market-data/watchlist/analysis?/advanceOutcomes&${pinned.searchParams}`;
		const crossOrigin = await page.request.post(action, {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { runKey },
			maxRedirects: 0
		});
		expect(crossOrigin.status()).toBe(403);
		const wrongScope = await page.request.post(action, {
			headers: { origin, accept: 'text/html' },
			form: { runKey: completedAnalysisRun },
			maxRedirects: 0
		});
		expect(wrongScope.status()).toBe(404);

		await outcomes.getByRole('button', { name: 'Check one pending outcome' }).click();
		const updated = new URL(page.url());
		expect(updated.hash).toBe('#watchlist-outcomes');
		for (const key of ['date', 'research', 'researchRun']) {
			expect(updated.searchParams.get(key)).toBe(pinned.searchParams.get(key));
		}
		await expect(outcomes.getByRole('alert')).toHaveCount(0);
		await outcomes.getByText(/99990.*20-session breakout.*Bullish/).click();
		await expect(
			table
				.getByText(/Waiting for (the price verification window|scheduled trading sessions)\./)
				.first()
		).toBeVisible();
		await page.getByRole('button', { name: '日本語' }).click();
		await expect(page.getByRole('region', { name: 'シグナルの仮想成績' })).toBeVisible();
		await page.getByRole('button', { name: 'English' }).click();
	});

	await test.step('manage private mock delivery and review its alert journal', async () => {
		const alerts = '/market-data/watchlist/analysis/alerts';
		await page.getByRole('link', { name: 'Alert journal' }).click();
		await expect(page).toHaveURL(origin + alerts);
		await expect(page.getByRole('heading', { name: 'Watchlist alert journal' })).toBeVisible();
		const settings = page.getByRole('region', { name: 'Mock delivery settings' });
		const journal = page.getByRole('region', { name: 'Alert history' });
		const enable = settings.getByRole('checkbox', { name: 'Enable mock delivery' });
		const limit = settings.getByLabel('Daily delivery limit');
		const save = settings.getByRole('button', { name: 'Save mock delivery settings' });
		const advance = journal.getByRole('button', { name: 'Advance mock processing' });
		await expect(enable).not.toBeChecked();
		await expect(limit).toHaveValue('10');
		await expect(advance).toHaveCount(0);
		await expect(journal.getByText('No alerts have been recorded yet.')).toBeVisible();

		const anonymous = await request.newContext();
		try {
			const denied = await anonymous.get(origin + alerts, { maxRedirects: 0 });
			expect(denied.status()).toBe(303);
			const login = new URL(denied.headers().location, origin);
			expect(login.pathname).toBe('/login');
			expect(login.searchParams.get('returnTo')).toBe(alerts);
		} finally {
			await anonymous.dispose();
		}
		const crossOrigin = await page.request.post(origin + alerts + '?/settings', {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { enabled: 'true', dailyLimit: '12' }
		});
		expect(crossOrigin.status()).toBe(403);

		await enable.check();
		await limit.fill('12');
		await save.click();
		await expect(settings.getByRole('status')).toHaveText('Mock delivery settings saved.');
		await expect(advance).toBeVisible();
		await advance.click();
		await expect(journal.getByRole('status')).toHaveText(
			/Alert history updated|No alert was processed/
		);
		await journal.getByRole('link', { name: 'Refresh history' }).click();
		await expect(enable).toBeChecked();
		await expect(limit).toHaveValue('12');
		await page.goto(origin + alerts + '?cursor=invalid');
		await expect(page.getByRole('alert')).toHaveText(
			'This history page is unavailable. Open the newest alerts.'
		);
		await page.getByRole('link', { name: 'Newest alerts' }).click();
		await expect(page).toHaveURL(origin + alerts);
		await page.getByRole('button', { name: '日本語' }).click();
		await expect(page.getByRole('heading', { name: 'ウォッチリスト通知履歴' })).toBeVisible();
		await page.getByRole('button', { name: 'English' }).click();
		await enable.uncheck();
		await save.click();
		await expect(advance).toHaveCount(0);
	});

	await test.step('find a symbol from a completed Japan scan and open its chart', async () => {
		await page.goto(origin + '/market-data');
		await expect(page.getByRole('link', { name: /AAPL.*Apple Inc\./ })).toBeVisible();
		await page.getByRole('searchbox', { name: 'Symbol or name' }).fill('706A');
		await page.getByRole('button', { name: 'Search', exact: true }).click();
		await expect(page).toHaveURL(origin + '/market-data?q=706A');
		await expect(page.getByRole('link', { name: /AAPL.*Apple Inc\./ })).toHaveCount(0);
		await page.getByRole('link', { name: /706A0.*Synthetic JP Daily Scan/ }).click();
		await expect(page.getByRole('heading', { name: scheduledSymbol })).toBeVisible();
		await expect(page.getByText('Synthetic JP Daily Scan · Japan · JPY')).toBeVisible();
		await expect(
			page.getByRole('img', { name: 'Daily price chart' }).locator('canvas').first()
		).toBeVisible();
	});

	let runWithoutBenchmark: string | null = null;
	await test.step('queue an offline analysis for the selected Japanese trading date', async () => {
		await page.goto(origin + '/market-data/jquants:99990');
		await page.getByRole('link', { name: 'Private offline analysis' }).click();
		await expect(page.getByLabel('Trading date')).toHaveValue(lastSession);
		const dateWithShortHistory = '2026-08-18';
		await page.getByLabel('Trading date').fill(dateWithShortHistory);
		await page.getByRole('button', { name: 'Queue offline analysis' }).click();
		await expect(page.getByRole('alert')).toContainText(
			'Confirmed history is needed for this trading date.'
		);
		await expect(page.getByLabel('Trading date')).toHaveValue(dateWithShortHistory);
		await page.getByLabel('Trading date').fill(lastSession);
		await page.getByRole('button', { name: 'Queue offline analysis' }).click();
		await expect(page.getByRole('status')).toHaveText('Queued');
		const runUrl = new URL(page.url());
		const run = runUrl.searchParams.get('run');
		runWithoutBenchmark = run;
		expect(run).toMatch(/^[a-f0-9]{64}$/);
		expect(runUrl.searchParams.get('session')).toBe(lastSession);
		await expect(page.getByLabel('Local worker command')).toHaveValue(
			'pnpm analysis:private --run ' + run
		);
		await page.getByRole('link', { name: 'Refresh status' }).click();
		await expect(page.getByRole('status')).toHaveText('Queued');
		const otherSymbol = await page.request.get(
			origin + '/market-data/jquants:706A0/analysis?run=' + run
		);
		expect(otherSymbol.status()).toBe(404);
	});

	await test.step('queue a separate run with the stored TOPIX benchmark', async () => {
		const path = origin + '/market-data/jquants:99990/analysis';
		await page.goto(path + '?session=' + lastSession);
		const benchmark = page.getByLabel('Benchmark (optional)');
		await expect(benchmark).toHaveValue('');
		const invalidBenchmark = await page.request.post(path + '?/queue', {
			headers: { origin, accept: 'text/html' },
			form: { session: lastSession, benchmarkId: 'jquants:99990' },
			maxRedirects: 0
		});
		expect(invalidBenchmark.status()).toBe(400);
		expect(await invalidBenchmark.text()).toContain('Choose TOPIX or leave the benchmark blank.');
		await benchmark.selectOption(topixId);
		await page.getByLabel('Trading date').fill(firstSession);
		await page.getByRole('button', { name: 'Queue offline analysis' }).click();
		await expect(page.getByRole('alert')).toContainText(
			'Confirmed TOPIX history is needed for this trading date.'
		);
		await expect(benchmark).toHaveValue(topixId);
		await page.getByLabel('Trading date').fill(lastSession);
		await page.getByRole('button', { name: 'Queue offline analysis' }).click();
		await expect(page.getByRole('status')).toHaveText('Queued');
		const run = new URL(page.url()).searchParams.get('run');
		expect(run).toMatch(/^[a-f0-9]{64}$/);
		expect(run).not.toBe(runWithoutBenchmark);
	});

	await test.step('review the published private indicators and scores', async () => {
		const response = await page.goto(
			origin + '/market-data/jquants:99990/analysis?run=' + completedAnalysisRun
		);
		expect(response?.headers()['cache-control']).toContain('no-store');
		await expect(page.getByRole('status')).toHaveText('Complete');
		await expect(
			page.getByRole('region', { name: 'Analysis run' }).getByText('TOPIX', { exact: true })
		).toBeVisible();
		const indicators = page.getByRole('region', { name: 'Indicators' });
		await expect(indicators.getByText('61.5', { exact: true })).toBeVisible();
		const scores = page.getByRole('region', { name: 'Scores' });
		const bullish = scores.getByRole('row', { name: /Bullish/ });
		await expect(bullish.getByRole('cell', { name: '70', exact: true })).toBeVisible();
		await expect(bullish.getByRole('cell', { name: 'B', exact: true })).toBeVisible();
		await expect(page.getByLabel('Local worker command')).toHaveCount(0);
	});

	await test.step('retry a failed private analysis from its owner page', async () => {
		await page.goto(origin + '/market-data/jquants:99990/analysis?run=' + failedAnalysisRun);
		await expect(page.getByRole('status')).toHaveText('Failed');
		await expect(page.getByRole('button', { name: 'Retry analysis' })).toBeVisible();
		await expect(page.getByLabel('Local worker command')).toHaveCount(0);
		await page.getByRole('button', { name: 'Retry analysis' }).click();
		await expect(page.getByRole('status')).toHaveText('Queued');
		await expect(page.getByText('Worker may start at')).toBeVisible();
		await expect(page.getByLabel('Local worker command')).toHaveValue(
			'pnpm analysis:private --run ' + failedAnalysisRun
		);
	});

	await test.step('import from a saved connection and open the stored daily chart', async () => {
		const foreignImport = await page.request.post(origin + importApi, {
			headers: { origin: 'http://untrusted.invalid' },
			data: {}
		});
		expect(foreignImport.status()).toBe(403);
		const invalidImport = await page.request.post(origin + importApi, {
			headers: { origin },
			data: {}
		});
		expect(invalidImport.status()).toBe(400);

		await page.goto(origin + '/market-data');
		await expect(page.getByRole('heading', { name: 'Market data' })).toBeVisible();
		await expect(page.getByRole('link', { name: /AAPL.*Apple Inc\./ })).toBeVisible();
		await expect(page.getByText(/100 left today · 3,000 left this month/)).toBeVisible();
		await page.getByLabel('Market and provider').selectOption('eodhd');
		await expect(page.getByText(/20 left today · 600 left this month/)).toBeVisible();
		await expect(page.getByText(/SOX\.INDX for an index/)).toBeVisible();
		await page.getByRole('textbox', { name: 'Symbol', exact: true }).fill('AAPL.US');
		await page.getByLabel('Start date').fill(firstSession);
		await page.getByLabel('End date').fill(lastSession);
		await page.route(origin + importApi, (route) => route.fulfill({ json: importedHistory }));
		const [importRequest] = await Promise.all([
			page.waitForRequest(origin + importApi),
			page.getByRole('button', { name: 'Import daily prices' }).click()
		]);
		expect(importRequest.method()).toBe('POST');
		expect(importRequest.postDataJSON()).toEqual({
			provider: 'eodhd',
			symbol: 'AAPL.US',
			from: firstSession,
			to: lastSession
		});
		await expect(page.getByRole('status')).toHaveText('Import complete.');
		await page.unroute(origin + importApi);
		await page.getByRole('link', { name: 'View chart' }).click();
		await expect(page.getByRole('heading', { name: 'AAPL' })).toBeVisible();
		expect(new URL(page.url()).searchParams.get('from')).toBe(firstSession);
		expect(new URL(page.url()).searchParams.get('to')).toBe(lastSession);
		await expect(page.getByText('Apple Inc. · United States · USD')).toBeVisible();
		const chart = page.getByRole('img', { name: 'Daily price chart' });
		await expect(chart.locator('canvas').first()).toBeVisible();
		const sessionControl = page.getByRole('slider', { name: 'Inspect a chart session' });
		await sessionControl.press('End');
		await expect(page.getByText('107.51', { exact: true })).toBeVisible();
		await sessionControl.press('Home');
		await expect(page.getByText('101.24', { exact: true })).toBeVisible();
		await expect(page.getByText('SMA 20', { exact: true })).toHaveCount(0);
		await expect(page.getByText('MACD', { exact: true })).toHaveCount(0);
		const split = page.getByRole('region', { name: 'Split history' });
		await page.route(origin + splitApi, (route) =>
			route.fulfill({
				json: {
					instrumentId: importedSymbol,
					from: firstSession,
					to: lastSession,
					observedAt,
					received: 0,
					requests: 1
				}
			})
		);
		const splitRequest = page.waitForRequest(origin + splitApi);
		await split.getByRole('button', { name: 'Fetch split history' }).click();
		expect((await splitRequest).postDataJSON()).toEqual({
			instrumentId: importedSymbol,
			from: firstSession,
			to: lastSession
		});
		await expect(split.getByRole('status')).toHaveText('Split observation saved.');
		await page.unroute(origin + splitApi);
		await page.getByRole('button', { name: '日本語' }).click();
		await expect(page.getByRole('heading', { name: '価格履歴' })).toBeVisible();
		await expect(page.getByText(/Apple Inc\./)).toBeVisible();
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		await page.getByRole('button', { name: 'ライトテーマ' }).click();
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
		await expect(page.getByRole('img', { name: '日足価格チャート' })).toBeVisible();
	});

	await test.step('display a stored index and protect normalized analysis inputs', async () => {
		await page.goto(origin + indexPath);
		await expect(page.getByRole('heading', { name: 'SOX.INDX' })).toBeVisible();
		await expect(page.getByText('日足 · 指数ポイント', { exact: true })).toBeVisible();
		await expect(
			page.getByRole('img', { name: '日足価格チャート' }).locator('canvas').first()
		).toBeVisible();
		await expect(page.getByText('出来高', { exact: true })).toHaveCount(0);
		await expect(page.getByRole('heading', { name: '株式分割履歴' })).toHaveCount(0);
		const privateInput = await page.request.get(origin + analysisPath);
		expect(privateInput.status(), privateInput.ok() ? undefined : await privateInput.text()).toBe(
			200
		);
		expect(privateInput.headers()['cache-control']).toContain('no-store');
		expect(privateInput.headers()['content-disposition']).toContain('attachment');
		const input = await privateInput.json();
		expect(input.calendar).toHaveLength(301);
		expect(input.instruments[0].bars).toHaveLength(301);
		expect(input.instruments[0].bars[0]).toMatchObject({
			open: 50,
			open_raw: 100,
			adjustment_policy: 'split_adjusted'
		});
	});

	await test.step('the owner can save an installation-wide provider call budget', async () => {
		await page.goto(origin + '/market-data/budget');
		const eodhd = page.getByRole('region', { name: 'EODHD' });
		await eodhd.getByRole('spinbutton', { name: '日次上限' }).fill('12');
		await eodhd.getByRole('spinbutton', { name: '月次上限' }).fill('90');
		await eodhd.getByRole('button', { name: '上限を保存' }).click();
		await expect(page.getByRole('status')).toHaveText('EODHD の上限を保存しました。');
		await page.getByRole('link', { name: '市場データ', exact: true }).last().click();
		await page.getByLabel('市場とプロバイダー').selectOption('eodhd');
		await expect(page.getByText(/本日12件 · 今月90件/)).toBeVisible();
	});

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
