import { expect, request, test, type Page } from '@playwright/test';
import type { Bar, Instrument } from '@trendivis/contracts';
import type { V03Candidate, V03Score } from '@trendivis/core';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from '../../apps/web/node_modules/wrangler/wrangler-dist/cli.js';
import { MarketCaptureWitnesses } from '../../apps/web/src/lib/server/market-capture-witnesses.ts';
import { MarketDailyScanStore } from '../../apps/web/src/lib/server/market-daily-scans.ts';
import {
	MarketImportStore,
	type MarketImportSummary
} from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketJQuantsPageStore } from '../../apps/web/src/lib/server/market-jquants-page-store.ts';
import { MarketIndexStore } from '../../apps/web/src/lib/server/market-index-store.ts';
import { MarketIndexPreparedStore } from '../../apps/web/src/lib/server/market-index-prepared.ts';
import { writeArtifact } from '../../apps/web/src/lib/server/v03/artifacts.ts';
import { UsUniverseStore } from '../../apps/web/src/lib/server/insights/us-universe-store.ts';
import { PrivateWatchlistAvailability } from '../../apps/web/src/lib/server/v03/private-watchlist-availability.ts';
import {
	mockPrivateResearch,
	PRIVATE_RESEARCH_MODEL,
	PRIVATE_RESEARCH_PROMPT_VERSION,
	type PrivateResearchInput
} from '../../apps/web/src/lib/server/v03/private-research-report.ts';
import { PrivateAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import { PrivateWatchlistSchedule } from '../../apps/web/src/lib/server/v03/watchlist-schedule.ts';
import { WatchlistAnalysisWorkspace } from '../../apps/web/src/lib/server/v03/watchlist-workspace.ts';
import {
	calculateLocalAnalysis,
	resolveLocalAnalysisImage
} from '../../scripts/analysis-local-compute.ts';
import {
	seedUsAnalysisHistory,
	usAnalysisBenchmark,
	usAnalysisSession,
	usAnalysisStock
} from '../fixtures/private-us-analysis.ts';

const setupKey = 'local-playwright-test-fixture-token-00001';
const analysisWorkerKey = randomBytes(32).toString('base64url');
const vaultKey = randomBytes(32).toString('base64');
const webhookTarget = 'browser-receiver';
const api = '/api/v1/auth/';
const protectedApi = '/api/v1/private-analysis/runs';
const connectionApi = '/api/v1/market-connection';
const importApi = '/api/v1/market-import';
const csvApi = '/api/v1/market-csv';
const csvPath = '/market-data/csv';
const backfillPath = '/market-data/backfill';
const topixPath = '/market-data/topix';
const recoveryPath = '/market-data/recovery';
const recoveryJob = '00000000-0000-4000-8000-000000000096';
const recoverySession = '2026-08-18';
const splitApi = '/api/v1/market-splits';
const importedSymbol = 'eodhd:US:AAPL';
const scheduledSymbol = '706A0';
const topixId = 'jquants:TOPIX';
const chartPath = '/market-data/' + importedSymbol;
const indexPath = '/market-data/eodhd:INDX:SOX';
const archiveIndexPath = '/market-data/indices/eodhd/SOX';
const archiveVixPath = '/market-data/indices/eodhd/VIX';
const analysisPath = '/market-data/jquants:99990/analysis-input?session=2026-08-20';
const watchlistRunsPath = '/market-data/watchlist/analysis/runs';
const comparisonPath = '/market-data/watchlist/analysis/cohorts';
const historicalRosterPath = '/market-data/watchlist/analysis/universe';
const historicalInputPath = '/market-data/watchlist/analysis/historical-input';
const historicalInputApi = '/api/v1/private-analysis/historical-input/';
const historicalInputSession = '2026-07-15';
const historicalInputSymbol = '86010';
const comparisonPublicationDate = '2026-08-04';
const comparisonCutoffJst = '2026-08-08T18:00:00';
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
let partialWatchlistRun: string;

async function chooseResearchPreference(page: Page, name: string) {
	const settings = page.locator('.research-dialog[open]');
	await expect(async () => {
		if (!(await settings.isVisible())) {
			const desktopControl = page.getByRole('button', { name: '設定・その他', exact: true });
			if (await desktopControl.isVisible()) await desktopControl.click({ timeout: 750 });
			else await page.getByRole('button', { name: 'その他', exact: true }).click({ timeout: 750 });
		}
		await expect(settings).toBeVisible({ timeout: 750 });
	}).toPass({ timeout: 5_000 });
	await settings.getByRole('button', { name }).click();
	await expect(settings).toBeHidden();
}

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
			},
			{
				code: '707A0',
				instrument: {
					id: 'jquants:707A0',
					provider: 'jquants',
					symbol: '707A0',
					name: 'Synthetic Listed Without Daily Price',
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

async function seedVerifiedReplay({ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket }) {
	const sessionDate = historicalInputSession;
	const observedAt = `${sessionDate}T08:10:00.000Z`;
	const witnessedAt = `${sessionDate}T08:25:00.000Z`;
	const now = () => Date.parse(observedAt);
	const instrument: Instrument = {
		id: 'jquants:' + historicalInputSymbol,
		provider: 'jquants',
		symbol: historicalInputSymbol,
		name: 'Synthetic Historical Equity',
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: 'stock'
	};
	const benchmark: Instrument = {
		...instrument,
		id: topixId,
		symbol: 'TOPIX',
		name: 'TOPIX',
		asset: 'index'
	};
	const calendar = exchangeSessions('JP', exchangeCalendarCoverage('JP').from, sessionDate)?.slice(
		-301
	);
	if (calendar?.length !== 301) throw new Error('Missing synthetic historical calendar');
	const bars: Bar[] = calendar.map(({ date, closesAt }, index) => ({
		session: date,
		open: 100 + index,
		high: 102 + index,
		low: 99 + index,
		close: 101 + index,
		volume: 5_000_000,
		volumeBasis: 'raw',
		adjustedClose: null,
		adjustment: { kind: 'none', factor: 1 },
		basis: 'raw',
		revision: `synthetic-historical:${date}`,
		availableAt: new Date(Date.parse(closesAt) + 5_400_000).toISOString()
	}));
	const scans = new MarketDailyScanStore(DB, { now });
	const pages = new MarketJQuantsPageStore(DB, HISTORY, { now });
	const witnesses = new MarketCaptureWitnesses(DB, () => Date.parse(witnessedAt));
	const job = await scans.ensure({ provider: 'jquants', exchange: 'JP', sessionDate });
	const lease = await scans.claim(job.id);
	if (!lease) throw new Error('Cannot claim the synthetic replay archive');
	const { leaseToken } = lease;
	const page = {
		jobId: job.id,
		sessionDate,
		leaseToken,
		observedAt,
		cursor: null,
		nextCursor: null
	};
	const master = await scans.next(job.id, leaseToken);
	if (!master) throw new Error('Missing synthetic replay master');
	await pages.savePage({
		...page,
		phase: 'master',
		items: [
			{ code: instrument.symbol, instrument },
			{
				code: '86020',
				instrument: {
					...instrument,
					id: 'jquants:86020',
					symbol: '86020',
					name: 'Synthetic Unpriced Equity'
				}
			}
		]
	});
	await scans.checkpoint(job.id, leaseToken, master, null);
	const prices = await scans.next(job.id, leaseToken);
	if (!prices) throw new Error('Missing synthetic replay prices');
	await pages.savePage({
		...page,
		phase: 'prices',
		skipped: 0,
		items: [{ code: instrument.symbol, bar: { ...bars.at(-1)!, availableAt: observedAt } }]
	});
	if ((await scans.checkpoint(job.id, leaseToken, prices, null))?.status !== 'complete')
		throw new Error('Synthetic replay archive did not complete');
	if (!(await witnesses.attestScan(job.id)))
		throw new Error('Synthetic historical replay scan did not receive a capture witness');
	const history = new MarketImportStore(DB, HISTORY);
	const warmup = await history.save({
		instrument,
		bars: bars.slice(0, -1),
		from: bars[0].session,
		to: bars[299].session,
		observedAt,
		requests: 0
	});
	const index = await history.save({
		instrument: benchmark,
		bars: bars.map((bar) => ({ ...bar, volume: null })),
		from: bars[0].session,
		to: sessionDate,
		observedAt,
		requests: 0
	});
	if (!(await witnesses.attestImport(warmup.id)))
		throw new Error('Synthetic historical replay warmup did not receive a capture witness');
	if (!(await witnesses.attestImport(index.id)))
		throw new Error('Synthetic historical replay benchmark did not receive a capture witness');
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
	const filler = Array.from({ length: 24 }, (_, index): Instrument => {
		const symbol = String(81000 + index * 10);
		return {
			...instruments[1],
			id: 'jquants:' + symbol,
			symbol,
			name: 'Synthetic ranked stock ' + symbol,
			localizedNames: undefined
		};
	});
	const universe = [...instruments, ...filler];
	const eligibleInstrumentIds = universe.map(({ id }) => id);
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
	const signal = {
		event_id: eventId,
		instrument_id: instrumentId,
		strategy_id: 'breakout_20',
		strategy_version: batchInput.strategyVersion,
		engine_version: batchInput.featureVersion,
		data_revision: inputRevision,
		event_date: firstSession,
		observed_date: firstSession,
		observed_at: snapshotAt,
		direction: 'bull' as const,
		score: 83,
		quality_flags: [],
		evidence_ids: []
	};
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
		candidateCount: universe.length,
		result: {
			instruments: universe,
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
					signal,
					...[...filler, instruments[1]].map(({ id }) => ({
						...signal,
						event_id: 'uncorroborated-test-signal:' + id,
						instrument_id: id,
						score: 60
					}))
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
					},
					...filler.map(({ id }, index) => ({
						...ranking,
						event_ids: [],
						strategy_ids: [],
						rank: index + 3,
						instrument_id: id,
						direction: 'bull' as const,
						score: 60,
						grade: 'C' as const
					}))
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
	const partial = await batch.enqueue({
		...batchInput,
		sessionDate: lastSession,
		inputManifestHash: 'c'.repeat(64),
		eligibleInstrumentIds: instruments.map(({ id }) => id)
	});
	const firstPartialLease = await batch.claim(partial.runKey);
	if (!firstPartialLease) throw new Error('Could not claim the first synthetic watchlist attempt');
	await batch.fail(partial.runKey, firstPartialLease.leaseToken, 'synthetic first attempt failure');
	if (!(await batch.retry(partial.runKey)))
		throw new Error('Could not retry the synthetic watchlist run');
	await DB.prepare('UPDATE analysis_runs SET retry_after_at = ? WHERE run_key = ?')
		.bind(observedAt, partial.runKey)
		.run();
	const partialLease = await batch.claim(partial.runKey);
	if (partialLease?.run.attempts !== 2)
		throw new Error('Could not claim the second synthetic watchlist attempt');
	const partialResult = await batch.finish(partial.runKey, partialLease.leaseToken, {
		completedInstrumentIds: [instruments[0].id],
		failures: { [instruments[1].id]: 'feature_input_invalid' },
		candidateCount: 0,
		result: {
			instruments,
			benchmark,
			requestedInstrumentIds: instruments.map(({ id }) => id),
			exclusions: [],
			historyKey: 'synthetic-partial-watchlist-history',
			partitions: [],
			analysis: {
				market: 'JP',
				session: lastSession,
				strategy_version: batchInput.strategyVersion,
				instruments: [],
				events: [],
				rankings: []
			}
		}
	});
	if (partialResult?.status !== 'partial' || !partialResult.retryAfterAt)
		throw new Error('Synthetic watchlist run did not become a retryable partial result');
	partialWatchlistRun = partial.runKey;
}

async function seedComparison({ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket }) {
	const session = comparisonPublicationDate;
	const publishedAt = session + 'T07:00:00.000Z';
	const inputCutoffAt = session + 'T06:45:00.000Z';
	const entry = '2026-08-05';
	const dueAt = '2026-08-07T06:30:00.000Z';
	const runKey = 'e'.repeat(64);
	const manifestHash = '1'.repeat(64);
	const inputRevision = `sha256:${'2'.repeat(64)}`;
	const version = 'browser-comparison';
	const observations = [
		{
			instrumentId: 'jquants:96010',
			strategyId: 'breakout_20',
			score: 90,
			availableAt: session + 'T08:00:00.000Z',
			gain: 1
		},
		{
			instrumentId: 'jquants:96020',
			strategyId: 'breakout_20',
			score: 85,
			availableAt: entry + 'T00:00:00.000Z',
			gain: 20
		},
		{
			instrumentId: 'jquants:96030',
			strategyId: 'momentum',
			score: 75,
			availableAt: null,
			gain: null
		}
	] as const;
	const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
	const statements = [
		DB.prepare(
			`INSERT INTO analysis_runs
			(run_key, market, session_date, input_manifest_hash, input_cutoff_at, feature_version,
			 strategy_version, eligible_ids_json, eligible_count, completed_count, status, created_at,
			 published_at, source, scope)
			VALUES (?1, 'JP', ?2, ?3, ?4, ?5, ?5, ?6, 3, 3, 'complete', ?7, ?7, 'private', 'watchlist')`
		).bind(
			runKey,
			session,
			manifestHash,
			inputCutoffAt,
			version,
			JSON.stringify(observations.map(({ instrumentId }) => instrumentId)),
			publishedAt
		)
	];
	for (const { instrumentId, strategyId, score, availableAt, gain } of observations) {
		const eventId = `browser-comparison:${instrumentId}`;
		const event = {
			event_id: eventId,
			instrument_id: instrumentId,
			direction: 'bull',
			score,
			event_date: session,
			observed_date: session,
			observed_at: inputCutoffAt,
			strategy_id: strategyId,
			strategy_version: version,
			engine_version: version,
			data_revision: inputRevision,
			quality_flags: [],
			evidence_ids: []
		};
		statements.push(
			DB.prepare('INSERT INTO private_watchlist_signals VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
				eventId,
				instrumentId,
				runKey,
				publishedAt,
				JSON.stringify(event),
				manifestHash,
				session
			)
		);
		if (!availableAt || gain === null) continue;
		const input: PrivateResearchInput = {
			version: 1,
			runKey,
			market: 'JP',
			session,
			asOf: inputCutoffAt,
			publishedAt,
			instrumentId,
			provider: 'jquants',
			manifestHash,
			featureVersion: version,
			strategyVersion: version,
			inputRevision,
			priceBasis: 'split_adjusted',
			qualityFlags: [],
			direction: 'bull',
			score,
			grade: score >= 90 ? 'S' : 'A',
			evidence: [
				{
					id: `signal:${eventId}`,
					kind: 'signal',
					eventId,
					strategyId,
					direction: 'bull',
					observedAt: inputCutoffAt
				}
			]
		};
		const outputs = [mockPrivateResearch(input, 'en'), mockPrivateResearch(input, 'ja')];
		const outcome = {
			sessions: 1,
			status: 'completed',
			reason: null,
			entryDate: entry,
			exitDate: entry,
			directionalReturnPct: gain,
			benchmarkExcessPct: gain,
			closeToClosePct: null,
			mfePct: null,
			maePct: null
		};
		const artifact = await writeArtifact(HISTORY, 'private/watchlist/outcomes', { event, outcome });
		statements.push(
			DB.prepare(
				`INSERT INTO private_research_reviews
				(run_key, instrument_id, market, session_date, strategy_version, input_hash, research_day,
				 created_at, model_id, prompt_version, input_json, output_en_json, output_ja_json, availability_version,
				 available_at, output_hash)
				VALUES (?1, ?2, 'JP', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, ?7, ?13)`
			).bind(
				runKey,
				instrumentId,
				session,
				version,
				hash([PRIVATE_RESEARCH_MODEL, PRIVATE_RESEARCH_PROMPT_VERSION, input]),
				availableAt.slice(0, 10),
				availableAt,
				PRIVATE_RESEARCH_MODEL,
				PRIVATE_RESEARCH_PROMPT_VERSION,
				JSON.stringify(input),
				JSON.stringify(outputs[0]),
				JSON.stringify(outputs[1]),
				hash(outputs)
			),
			DB.prepare(
				`INSERT INTO private_watchlist_evaluations
				(event_id, horizon, calendar_coverage, entry_date, exit_date, due_at, status, outcome_json,
				 artifact_key, evaluated_at)
				VALUES (?1, 1, 'browser-comparison', ?2, ?2, ?3, 'completed', ?4, ?5, ?3)`
			).bind(eventId, entry, dueAt, JSON.stringify(outcome), artifact.key)
		);
	}
	await DB.batch(statements);
}

async function seedHoldout({ DB, HISTORY }: { DB: D1Database; HISTORY: R2Bucket }) {
	const coverage = exchangeCalendarCoverage('JP');
	const calendar = exchangeSessions('JP', '2026-05-07', '2026-05-29');
	if (!calendar) throw new Error('The synthetic holdout calendar is unavailable');
	const scenarios = [
		{ date: '2026-05-07', kind: 'train' },
		{ date: '2026-05-08', kind: 'no-proof' },
		{ date: '2026-05-12', kind: 'embargo' },
		{ date: '2026-05-13', kind: 'late-outcome' },
		{ date: '2026-05-14', kind: 'late-publication' },
		{ date: '2026-05-22', kind: 'test' }
	];
	for (const [index, { date, kind }] of scenarios.entries()) {
		const position = calendar.findIndex((session) => session.date === date);
		const decision = calendar[position];
		const entry = calendar[position + 1];
		if (!decision || !entry?.opensAt) throw new Error('Missing synthetic holdout session');
		const observedAt = decision.closesAt;
		const publishedAt = `${date}T08:20:00.000Z`;
		const eventId = `browser-holdout:${kind}`;
		const runKey = createHash('sha256').update(eventId).digest('hex');
		const manifestHash = createHash('sha256').update(`manifest:${eventId}`).digest('hex');
		const instrumentId = `jquants:905${index}0`;
		const event = {
			event_id: eventId,
			instrument_id: instrumentId,
			event_date: date,
			observed_date: date,
			observed_at: observedAt,
			direction: 'bull',
			score: 85,
			strategy_id: 'breakout_20',
			strategy_version: 'browser-holdout',
			engine_version: 'browser-holdout',
			data_revision: `synthetic:${date}`,
			quality_flags: [],
			evidence_ids: []
		};
		const snapshot = await writeArtifact(HISTORY, 'private/browser-holdout-fixture', { event });
		await DB.batch([
			DB.prepare(
				`INSERT INTO analysis_runs (run_key,market,source,scope,session_date,input_manifest_hash,
				input_cutoff_at,feature_version,strategy_version,eligible_ids_json,eligible_count,completed_count,
				status,published_at,created_at,snapshot_key,snapshot_sha256)
				VALUES (?1,'JP','private','watchlist',?2,?3,?4,'browser-holdout','browser-holdout',
				?5,1,1,'complete',?6,?6,?7,?8)`
			).bind(
				runKey,
				date,
				manifestHash,
				observedAt,
				JSON.stringify([instrumentId]),
				publishedAt,
				snapshot.key,
				snapshot.hash
			),
			DB.prepare('INSERT INTO private_watchlist_signals VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
				eventId,
				instrumentId,
				runKey,
				publishedAt,
				JSON.stringify(event),
				manifestHash,
				date
			)
		]);
		if (kind !== 'no-proof') {
			const verifiedAt = kind === 'late-publication' ? entry.opensAt : `${date}T08:21:00.000Z`;
			const marked = await new PrivateWatchlistAvailability(DB, () =>
				Date.parse(verifiedAt)
			).publication(runKey);
			if (!marked) throw new Error('Failed to seed the publication witness');
		}
		if (kind !== 'train' && kind !== 'late-outcome' && kind !== 'test') continue;
		const dueAt = new Date(Date.parse(entry.closesAt) + 48 * 60 * 60_000).toISOString();
		const evaluatedAt = new Date(Date.parse(dueAt) + 60_000).toISOString();
		const witnessedAt = kind === 'late-outcome' ? '2026-05-18T00:00:00.000Z' : evaluatedAt;
		const outcome = {
			sessions: 1,
			status: 'completed',
			reason: null,
			entryDate: entry.date,
			exitDate: entry.date,
			directionalReturnPct: 2,
			benchmarkExcessPct: 1.5,
			closeToClosePct: 2,
			mfePct: 3,
			maePct: -1
		};
		const artifact = await writeArtifact(HISTORY, 'private/watchlist/outcomes', { event, outcome });
		await DB.prepare(
			`INSERT INTO private_watchlist_evaluations (event_id,horizon,calendar_coverage,entry_date,exit_date,
			due_at,evaluated_at,status,outcome_json,artifact_key)
			VALUES (?1,1,?2,?3,?3,?4,?5,'completed',?6,?7)`
		)
			.bind(
				eventId,
				`${coverage.from}/${coverage.to}`,
				entry.date,
				dueAt,
				evaluatedAt,
				JSON.stringify(outcome),
				artifact.key
			)
			.run();
		const marked = await new PrivateWatchlistAvailability(DB, () =>
			Date.parse(witnessedAt)
		).outcome(eventId, 1, artifact.key);
		if (!marked) throw new Error('Failed to seed the outcome witness');
	}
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
		await proxy.env.DB.batch([
			proxy.env.DB.prepare(
				`INSERT INTO market_daily_scans
					(id, mode, provider, exchange, session_date, status, available_at)
					VALUES (?, 'fixture', 'jquants', 'JP', ?, 'failed', ?)`
			).bind(recoveryJob, recoverySession, Date.parse('2026-08-18T10:00:00Z')),
			proxy.env.DB.prepare(
				`INSERT INTO market_daily_scan_symbols (job_id, symbol, attempts, status, error_code)
					VALUES (?, '7203', 3, 'failed', 'transport_error')`
			).bind(recoveryJob)
		]);
		const digestAcceptedAt = `${lastSession}T12:05:00.000Z`;
		await proxy.env.DB.prepare(
			`INSERT INTO private_watchlist_digest_batches
				(destination,slot_day,credential_version,activated_at,payload_json,member_count,status,
					created_at,available_at,attempts,delivered_at,remote_message_id)
				VALUES ('discord',?,1,?,'{}',3,'delivered',?,?,1,?,'synthetic-digest-receipt')`
		)
			.bind(
				lastSession,
				`${lastSession}T01:00:00.000Z`,
				digestAcceptedAt,
				digestAcceptedAt,
				digestAcceptedAt
			)
			.run();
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
		await seedUsAnalysisHistory(proxy.env);
		const benchmarkStart = '2026-08-18';
		await store.save({
			instrument: {
				...stock,
				id: 'eodhd:INDX:GSPC',
				symbol: 'GSPC.INDX',
				name: 'S&P 500',
				mic: 'XXXX',
				asset: 'index'
			},
			bars: [benchmarkStart, firstSession].map((session, index) => ({
				...bars[index],
				session,
				volume: null
			})),
			from: benchmarkStart,
			to: firstSession,
			requests: 0,
			observedAt
		});
		const indexStore = new MarketIndexStore(proxy.env.DB, proxy.env.HISTORY);
		for (const [session, close] of [
			['2025-08-20', 4_000],
			['2026-08-14', 5_170],
			['2026-08-17', 5_180],
			['2026-08-18', 5_185],
			[firstSession, 5_190],
			[lastSession, 5_200]
		] as const) {
			const indexToken = await indexStore.claim('eodhd', session, Date.parse(observedAt));
			if (!indexToken)
				throw new Error(`Could not claim the synthetic SOX index capture for ${session}`);
			const ohlc =
				session === firstSession
					? { open: null, high: null, low: null }
					: { open: close - 100, high: close + 20, low: close - 120 };
			const savedIndex = await indexStore.save(
				'eodhd',
				session,
				indexToken,
				[
					{ code: 'SOX', ...ohlc, close },
					{ code: 'VIX', ...ohlc, close }
				],
				Date.parse(observedAt)
			);
			if (!savedIndex)
				throw new Error(`Could not save the synthetic SOX index archive for ${session}`);
		}
		const preparedIndices = new MarketIndexPreparedStore(proxy.env.DB, proxy.env.HISTORY);
		await preparedIndices.prepareMonth('eodhd', '2025-08');
		await preparedIndices.prepareMonth('eodhd', '2026-08');
		const usHistorySchedule = exchangeSessions('US', '2025-08-19', '2026-08-19');
		if (!usHistorySchedule?.length) throw new Error('Missing synthetic US OHLC schedule');
		const usHistoryBars = usHistorySchedule
			.filter(({ date }) => date !== '2026-08-18')
			.map(({ date }, index) => ({
				session: date,
				open: 100 + index,
				high: 103 + index,
				low: 98 + index,
				close: 101 + index,
				volume: 500 + index
			}));
		const universe = new UsUniverseStore(proxy.env.DB, proxy.env.HISTORY);
		const universeSession = '2026-08-19';
		await universe.ensureJob(
			universeSession,
			[
				{
					symbol: 'LONG',
					name: 'History Example',
					venue: 'NYSE',
					identity: 'browser-history-example',
					securityId: 'browser-continuous'
				}
			],
			`${universeSession}T20:45:00.000Z`,
			Date.parse(`${universeSession}T20:45:00.000Z`)
		);
		const leaseToken = 'browser-history-example-lease';
		const claimed = await universe.claimNext(universeSession, leaseToken);
		if (!claimed) throw new Error('Could not claim synthetic US OHLC fixture');
		const rawCapture = {
			symbol: 'LONG',
			from: usHistorySchedule[0]!.date,
			to: universeSession,
			bars: usHistoryBars,
			splits: []
		};
		const complete = await universe.completeSymbol(universeSession, leaseToken, 'LONG', {
			recentRows: {
				bars: usHistoryBars
					.slice(-65)
					.map(({ session, close, volume }) => ({ date: session, close, volume })),
				splits: [],
				high52Week: null
			},
			rawBytes: Buffer.from(JSON.stringify(rawCapture)),
			hasData: true
		});
		if (!complete) throw new Error('Could not complete synthetic US OHLC fixture');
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
		await seedComparison(proxy.env);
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
		timeout: 60_000,
		maxBuffer: 4 * 1024 * 1024
	});
	importedHistory = await seedImportedHistory(configPath, state);
	await startWorker(state);
});

async function startWorker(persist: string, renewalHome = false) {
	const child = spawn(
		process.execPath,
		[
			wrangler,
			'dev',
			'--config',
			join(persist, 'wrangler.json'),
			'--local',
			'--persist-to',
			persist,
			'--ip',
			'127.0.0.1',
			'--port',
			String(port),
			'--var',
			'FIXTURE_MODE:enabled',
			'--var',
			'INSIGHTS_MODE:private',
			'--var',
			`RENEWAL_HOME:${renewalHome ? 'enabled' : 'disabled'}`,
			'--var',
			'RENEWAL_NEWS:enabled',
			'--var',
			'MARKET_BACKFILL_MODE:fixture',
			'--var',
			'MARKET_TOPIX_MODE:fixture',
			'--var',
			'MARKET_SCAN_MODE:fixture',
			'--var',
			'AUTH_ORIGIN:' + origin,
			'--var',
			'AUTH_SETUP_KEY:' + setupKey,
			'--var',
			'ANALYSIS_WORKER_KEY:' + analysisWorkerKey,
			'--var',
			'MARKET_DATA_VAULT_KEY:' + vaultKey,
			'--var',
			'WATCHLIST_WEBHOOK_TARGET:' + webhookTarget
		],
		{
			cwd: persist,
			env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
			stdio: ['ignore', 'pipe', 'pipe']
		}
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
}

async function stopWorker() {
	if (worker && worker.exitCode === null && worker.signalCode === null) {
		const stopped = new Promise<void>((resolve) => worker?.once('exit', () => resolve()));
		worker.kill();
		await stopped;
	}
	worker = undefined;
}

test.afterAll(async () => {
	await stopWorker();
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
	test.setTimeout(60_000);
	const createCohortReport = async (from: string) => {
		const response = await page.request.post(origin + comparisonPath + '?/run', {
			headers: { origin, accept: 'text/html' },
			form: {
				from,
				to: '2026-05-22',
				asOf: '2026-05-28T19:00',
				direction: 'all',
				scoreThreshold: '60',
				costBps: '10',
				slippageBps: '5'
			},
			maxRedirects: 0,
			timeout: 15_000
		});
		expect(response.status()).toBe(303);
		const reportUrl = new URL(response.headers().location ?? '', origin);
		expect(reportUrl.pathname).toBe(comparisonPath);
		expect(reportUrl.searchParams.get('report')).toMatch(/^[a-f0-9]{64}$/);
		return reportUrl.href;
	};
	const denied = await page.request.get(origin + protectedApi);
	expect(denied.status()).toBe(401);
	expect(denied.headers()['cache-control']).toContain('no-store');
	const privateMarketBeforeLogin = await page.request.get(origin + '/api/v1/insights/market');
	expect(privateMarketBeforeLogin.status()).toBe(401);
	expect(privateMarketBeforeLogin.headers()['cache-control']).toContain('no-store');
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
	for (const action of ['preview', 'commit']) {
		const anonymousCsv = await page.request.post(`${origin}${csvApi}/${action}`, {
			headers: { origin }
		});
		expect(anonymousCsv.status()).toBe(401);
		expect(anonymousCsv.headers()['cache-control']).toContain('no-store');
	}
	const anonymousCsvPage = await page.request.get(origin + csvPath, { maxRedirects: 0 });
	expect(anonymousCsvPage.status()).toBe(303);
	expect(anonymousCsvPage.headers()['cache-control']).toContain('no-store');
	const csvSignIn = new URL(anonymousCsvPage.headers().location, origin);
	expect(csvSignIn.origin).toBe(origin);
	expect(csvSignIn.pathname).toBe('/login');
	expect(csvSignIn.searchParams.get('returnTo')).toBe(csvPath);
	const anonymousBackfill = await page.request.get(origin + backfillPath, { maxRedirects: 0 });
	expect(anonymousBackfill.status()).toBe(303);
	expect(anonymousBackfill.headers()['cache-control']).toContain('no-store');
	const backfillSignIn = new URL(anonymousBackfill.headers().location, origin);
	expect(backfillSignIn.origin).toBe(origin);
	expect(backfillSignIn.pathname).toBe('/login');
	expect(backfillSignIn.searchParams.get('returnTo')).toBe(backfillPath);
	const anonymousTopix = await page.request.get(origin + topixPath, { maxRedirects: 0 });
	expect(anonymousTopix.status()).toBe(303);
	expect(anonymousTopix.headers()['cache-control']).toContain('no-store');
	const topixSignIn = new URL(anonymousTopix.headers().location, origin);
	expect(topixSignIn.origin).toBe(origin);
	expect(topixSignIn.pathname).toBe('/login');
	expect(topixSignIn.searchParams.get('returnTo')).toBe(topixPath);
	const anonymousRecovery = await page.request.get(origin + recoveryPath, { maxRedirects: 0 });
	expect(anonymousRecovery.status()).toBe(303);
	expect(anonymousRecovery.headers()['cache-control']).toContain('no-store');
	expect(anonymousRecovery.headers().location).toBe('/login?returnTo=%2Fmarket-data%2Frecovery');
	const datedIndexChart = `${archiveIndexPath}?date=${firstSession}`;
	const anonymousIndexChart = await page.request.get(origin + datedIndexChart, { maxRedirects: 0 });
	expect(anonymousIndexChart.status()).toBe(303);
	expect(anonymousIndexChart.headers()['cache-control']).toContain('no-store');
	expect(new URL(anonymousIndexChart.headers().location, origin).searchParams.get('returnTo')).toBe(
		datedIndexChart
	);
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
		const signIn = new URL(response.headers()['location'], origin);
		expect(signIn.pathname).toBe('/login');
		expect(signIn.searchParams.get('returnTo')).toBe(
			path === '/market-data/budget' || path === indexPath ? path : null
		);
		expect(response.headers()['cache-control']).toContain('no-store');
	}
	const anonymousJournal = await page.request.get(origin + watchlistRunsPath, { maxRedirects: 0 });
	expect(anonymousJournal.status()).toBe(303);
	expect(anonymousJournal.headers()['cache-control']).toContain('no-store');
	const journalSignIn = new URL(anonymousJournal.headers()['location'], origin);
	expect(journalSignIn.pathname).toBe('/login');
	expect(journalSignIn.searchParams.get('returnTo')).toBe(watchlistRunsPath);
	const anonymousRoster = await page.request.get(origin + historicalRosterPath, {
		maxRedirects: 0
	});
	expect(anonymousRoster.status()).toBe(303);
	expect(anonymousRoster.headers()['cache-control']).toContain('no-store');
	expect(new URL(anonymousRoster.headers().location, origin).searchParams.get('returnTo')).toBe(
		historicalRosterPath
	);
	const anonymousInput = await page.request.get(origin + historicalInputApi + 'd'.repeat(64));
	expect(anonymousInput.status()).toBe(401);
	expect(anonymousInput.headers()['cache-control']).toContain('no-store');
	const reportPath = `${comparisonPath}?report=${'2'.repeat(64)}`;
	const anonymousReport = await page.request.get(origin + reportPath, { maxRedirects: 0 });
	expect(anonymousReport.status()).toBe(303);
	expect(anonymousReport.headers()['cache-control']).toContain('no-store');
	expect(new URL(anonymousReport.headers().location, origin).searchParams.get('returnTo')).toBe(
		reportPath
	);
	await page.goto(origin + '/connections');
	await expect(page).toHaveURL(origin + '/login?returnTo=%2Fconnections');
	await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
	await expect(page.getByRole('heading', { name: '最初のパスキーを設定' })).toBeVisible();
	await expect(page.getByLabel('初回設定キー')).toBeVisible();
	await page.getByRole('button', { name: 'English', exact: true }).click();
	await expect(page.locator('html')).toHaveAttribute('lang', 'en');
	await expect(page.getByRole('heading', { name: 'Set up your first passkey' })).toBeVisible();
	await expect(page.getByLabel('One-time setup key')).toBeVisible();
	await page.goto(origin + '/login');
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
	await expect(page).toHaveURL(origin + '/today');
	expect((await page.request.get(origin + protectedApi)).status()).toBe(200);
	await test.step('keep owner tools inside the shared frame on a narrow screen', async () => {
		const desktop = page.viewportSize();
		await page.setViewportSize({ width: 360, height: 800 });
		for (const path of [
			'/today',
			'/analyses',
			'/ai-settings',
			'/ai-costs',
			'/connections',
			'/passkeys',
			'/market-data',
			csvPath,
			backfillPath,
			topixPath,
			recoveryPath,
			'/market-data/news',
			'/market-data/budget',
			'/market-data/watchlist',
			'/market-data/watchlist/analysis',
			'/market-data/watchlist/analysis/alerts',
			watchlistRunsPath,
			comparisonPath,
			historicalRosterPath,
			historicalInputPath,
			chartPath,
			archiveIndexPath
		]) {
			await test.step(path, async () => {
				expect((await page.goto(origin + path))?.status()).toBe(200);
				const main = page.locator('main.workspace-content');
				await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
				await expect(main.locator('.panel').first()).toBeVisible();
				expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
					360
				);
				if (['/today', '/market-data', '/ai-settings'].includes(path)) {
					await page.screenshot({ path: test.info().outputPath(`${path.slice(1)}-owner-360.png`) });
				}
			});
		}
		await page.goto(origin + '/today');
		await page.getByRole('link', { name: 'データ状況', exact: true }).click();
		await expect(page).toHaveURL(origin + '/today#market-details');
		await expect(page.locator('#market-details h2').first()).toBeInViewport();
		if (desktop) await page.setViewportSize(desktop);
	});
	await expect(page.getByRole('link', { name: '分析ツール' })).toHaveCount(0);
	await page.getByRole('button', { name: '設定・その他' }).click();
	const settings = page.getByRole('dialog', { name: '設定・その他' });
	await expect(settings.getByRole('link', { name: 'データ接続' })).toBeVisible();
	await expect(settings.getByRole('link', { name: '従来のダッシュボード' })).toHaveCount(0);
	await page.keyboard.press('Escape');
	for (const fixtureApi of ['/api/v1/analysis/runs', '/api/v1/signals', '/api/v1/dashboard']) {
		expect((await page.request.get(origin + fixtureApi)).status()).toBe(404);
	}
	for (const fixturePage of ['/analysis', '/signals']) {
		const retired = await page.request.get(origin + fixturePage, { maxRedirects: 0 });
		expect(retired.status()).toBe(303);
		expect(retired.headers().location).toBe('/discover');
	}
	const oldDashboard = await page.request.get(origin + '/?legacy=1', { maxRedirects: 0 });
	expect(oldDashboard.status()).toBe(307);
	expect(oldDashboard.headers().location).toBe('/today');

	await test.step('keep Japanese and English consistent across market data and connections', async () => {
		await page.goto(origin + '/market-data');
		await expect(page.locator('html')).toHaveAttribute('lang', 'en');
		await expect(page.getByRole('heading', { name: 'Market data', exact: true })).toBeVisible();
		const englishIndexLink = page
			.locator('.research-page-header')
			.getByRole('link', { name: 'Market indices' });
		await expect(englishIndexLink).toHaveAttribute('href', '/market-data/indices');
		await page.goto(origin + '/market-data?source=csv');
		await expect(
			page.locator('.research-page-header').getByRole('link', { name: 'Market indices' })
		).toHaveAttribute('href', '/market-data/indices');
		await page.goto(origin + '/market-data');
		await chooseResearchPreference(page, '日本語');
		await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
		await expect(page.getByRole('heading', { name: '市場データ', exact: true })).toBeVisible();
		await expect(
			page.locator('.research-page-header').getByRole('link', { name: '株価指数一覧' })
		).toHaveAttribute('href', '/market-data/indices');
		await page.goto(origin + '/market-data?source=csv');
		await expect(
			page.locator('.research-page-header').getByRole('link', { name: '株価指数一覧' })
		).toHaveAttribute('href', '/market-data/indices');

		await page.goto(origin + '/connections');
		await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
		await expect(page.getByRole('heading', { name: '市場データ接続', exact: true })).toBeVisible();
		await expect(page.getByText('APIキーは暗号化して保存します。', { exact: true })).toBeVisible();
		await expect(
			page.getByText('Trendivis encrypts the key before storing it.', { exact: true })
		).toHaveCount(0);
		await chooseResearchPreference(page, 'English');
		await expect(page.locator('html')).toHaveAttribute('lang', 'en');
		await expect(
			page.getByRole('heading', { name: 'Market data connection', exact: true })
		).toBeVisible();
		await expect(
			page.getByText('Trendivis encrypts the key before storing it.', { exact: true })
		).toBeVisible();

		await page.goto(origin + '/market-data');
		await expect(page.locator('html')).toHaveAttribute('lang', 'en');
		await expect(page.getByRole('heading', { name: 'Market data', exact: true })).toBeVisible();
	});

	await test.step('publish an archived US roster from the signed-in market page', async () => {
		expect((await page.request.get(origin + '/api/v1/insights/market')).status()).toBe(202);
		const schedule = exchangeSessions('US', '2026-05-01', '2026-08-19')!.slice(-65);
		const historyFrom = schedule[0]!.date;
		const earlierPrices = schedule.flatMap(({ date }, index) =>
			date === '2026-08-18' ? [] : [[date, 100 + index, 500]]
		);
		const capture = Buffer.from(
			JSON.stringify({
				version: 1,
				session: '2026-08-19',
				historyFrom,
				cutoff: '2026-08-19T20:45:00Z',
				listings: [
					{
						securityId: 'browser-stock',
						symbol: 'TEST',
						name: 'Imported Example',
						venue: 'NYSE',
						product: 'common_stock',
						currency: 'USD'
					},
					{
						securityId: 'browser-continuous',
						symbol: 'LONG',
						name: 'History Example',
						venue: 'NYSE',
						product: 'common_stock',
						currency: 'USD'
					}
				],
				prices: [
					{ securityId: 'browser-stock', bars: [['2026-08-19', 120, 500]] },
					{ securityId: 'browser-continuous', bars: earlierPrices, splitsFrom: historyFrom }
				]
			})
		);
		const seededCapture = await page.request.post(origin + '/today?/publishUs', {
			headers: { origin },
			multipart: {
				capture: {
					name: 'us-capture.json',
					mimeType: 'application/json',
					buffer: capture
				}
			}
		});
		expect(seededCapture.status()).toBe(200);
		await page.goto(origin + '/today');
		await expect(page.getByText('この市場の集計版を準備しています')).toHaveCount(1);
		await expect(page.getByRole('region', { name: '運用情報・収集状況' })).toBeVisible();
		await page.getByText('所有者向け: 市場データの更新', { exact: true }).click();
		await expect(page.getByRole('button', { name: '米国株をAPIで更新' })).toBeVisible();
		const coverage = await page.request.get(origin + '/api/v1/insights/market');
		expect(coverage.status()).toBe(200);
		expect(await coverage.json()).toMatchObject({
			markets: [
				{ market: 'JP', status: 'preparing' },
				{ market: 'US', status: 'ready', scope: 'imported' }
			]
		});
		await test.step('keeps the index chart controls above the analysis panel', async () => {
			await page.goto(origin + '/markets?market=US');
			const index = page.getByRole('region', { name: 'S&P 500の推移' });
			const chart = index.getByRole('img', { name: 'S&P 500 の終値推移' });
			const slider = index.getByRole('slider', { name: '表示日' });
			const credit = index.getByRole('link', { name: /TradingView Lightweight Charts/ });
			const analysis = index.getByRole('region', { name: 'S&P 500 のAI分析' });
			const viewport = page.viewportSize()!;
			try {
				for (const width of [viewport.width, 320]) {
					await page.setViewportSize({ width, height: viewport.height });
					await expect(chart.locator('canvas').first()).toBeVisible();
					await expect(slider).toBeVisible();
					await expect(analysis).toBeVisible();
					const creditBox = (await credit.boundingBox())!;
					const analysisBox = (await analysis.boundingBox())!;
					expect(analysisBox.y).toBeGreaterThanOrEqual(creditBox.y + creditBox.height);
					expect(
						await page.evaluate(() => document.documentElement.scrollWidth)
					).toBeLessThanOrEqual(width);
				}
			} finally {
				await page.setViewportSize(viewport);
			}
		});
		await page.goto(origin + '/discover?market=US&goals=D&sort=yield_desc');
		await expect(page.getByRole('checkbox', { name: /配当実績/ })).toHaveCount(0);
		await expect(page.getByRole('checkbox', { name: /売上と利益/ })).toHaveCount(0);
		await expect(page.getByText('Imported Example', { exact: true }).first()).toBeVisible();
		const importedRow = page.locator('.company-row').filter({ hasText: 'Imported Example' });
		await expect(importedRow.getByText('実績配当利回り', { exact: true })).toHaveCount(0);
		await importedRow.getByRole('link', { name: '会社を見る' }).click();
		await expect(page.getByRole('heading', { name: '利益はどう変わった？' })).toHaveCount(0);
		await expect(page.getByRole('heading', { name: '株価の推移' })).toBeVisible();
		await expect(page.getByText('比較できる価格履歴は1取引日のみです。')).toBeVisible();
		await test.step('shows an unavailable AI analysis while retaining the authenticated price view', async () => {
			const panel = page.getByRole('region', { name: 'この銘柄のAI分析' });
			await panel.getByRole('button', { name: '分析する' }).click();
			await expect(
				panel.getByText('AI設定で、この分析に使うモデルと料金を確認してください。')
			).toBeVisible();
			await expect(page.getByRole('heading', { name: '株価の推移' })).toBeVisible();
			await page.goto(origin + '/ai-costs');
			await expect(page.getByText('この条件に一致するAPI呼び出しはありません。')).toBeVisible();
			await page.goBack();
		});
		await expect(page.getByRole('heading', { name: 'テクニカル指標' })).toHaveCount(0);
		const legacyUrl = new URL(page.url());
		const detailPath = legacyUrl.pathname;
		legacyUrl.pathname = `${detailPath}/price-analysis`;
		legacyUrl.searchParams.set('period', '1y');
		const oldPriceAnalysis = await page.request.get(legacyUrl.toString(), { maxRedirects: 0 });
		expect(oldPriceAnalysis.status()).toBe(308);
		const oldPriceAnalysisTarget = new URL(oldPriceAnalysis.headers().location, origin);
		expect(oldPriceAnalysisTarget.pathname).toBe(detailPath);
		expect(oldPriceAnalysisTarget.searchParams.get('market')).toBe('US');
		expect(oldPriceAnalysisTarget.searchParams.get('snapshotId')).toBe(
			legacyUrl.searchParams.get('snapshotId')
		);
		expect(oldPriceAnalysisTarget.searchParams.get('period')).toBe('1y');
		expect(oldPriceAnalysisTarget.hash).toBe('#price-analysis');
		await page.goto(legacyUrl.toString());
		await expect(page).toHaveURL(/period=1y.*#price-analysis$/);
		await expect(page.getByRole('heading', { name: 'Imported Example' })).toBeVisible();
		await expect(page.getByRole('heading', { name: '株価の推移' })).toBeVisible();
		await page.goto(origin + '/discover?market=US&q=LONG');
		await page.getByRole('link', { name: '会社を見る' }).click();
		await expect(page.getByRole('heading', { name: 'History Example' })).toBeVisible();
		await page.getByRole('button', { name: '1か月', exact: true }).click();
		await expect(page).toHaveURL(/period=1m/);
		const movingAverage = page.locator('.technical-metric').filter({ hasText: 'SMA 50' });
		await expect(movingAverage).toContainText('2026-08-17 時点');
		const mainChart = page.locator('.price-history .chart-visual .chart');
		await expect(mainChart).toHaveCount(1);
		await expect(page.locator('.technical-analysis canvas')).toHaveCount(0);
		await page.getByRole('button', { name: 'ローソク足', exact: true }).click();
		await page.getByRole('button', { name: '週足', exact: true }).click();
		await page.getByRole('checkbox', { name: '出来高', exact: true }).check();
		await expect(mainChart).toHaveCount(1);
		await expect(page.locator('.technical-analysis canvas')).toHaveCount(0);
		await page.goto(origin + '/discover?market=US&goals=B&budgetUsd=200&sort=cost_asc');
		await expect(page.getByRole('checkbox', { name: /予算/ })).toBeChecked();
		await expect(
			page.locator('.company-row').filter({ hasText: 'Imported Example' })
		).toBeVisible();
		await page.getByText('条件を調整', { exact: true }).click();
		await expect(page.getByRole('spinbutton', { name: '米ドルでの予算' })).toHaveValue('200');
		await expect(page.getByRole('spinbutton', { name: '円での予算' })).toHaveCount(0);
	});

	await test.step('hide simulated research and delivery from saved-data tools', async () => {
		const analysis = '/market-data/watchlist/analysis';
		await page.goto(origin + analysis + '?date=' + firstSession);
		await expect(page.getByRole('region', { name: 'Published watchlist ranking' })).toBeVisible();
		await expect(page.getByRole('region', { name: 'Offline mock research' })).toHaveCount(0);
		const alerts = analysis + '/alerts';
		await page.goto(origin + alerts);
		await expect(page.getByRole('heading', { name: 'Watchlist alert journal' })).toBeVisible();
		await expect(page.getByRole('region', { name: 'Mock delivery settings' })).toHaveCount(0);
		await expect(page.getByRole('option', { name: 'Mock', exact: true })).toHaveCount(0);
		for (const action of [analysis + '?/researchSettings', alerts + '?/settings']) {
			const response = await page.request.post(origin + action, {
				headers: { origin, accept: 'text/html' },
				form: {}
			});
			expect(response.status()).toBe(404);
		}
	});

	await test.step('manage the Logo.dev key from Data connections', async () => {
		const logoApi = `${origin}/api/v1/logo-dev-connection`;
		const firstKey = 'pk_first-local-logo-fixture';
		const replacement = 'pk_replacement-local-logo-fixture';
		await page.route('https://img.logo.dev/**', (route) => route.fulfill({ status: 404 }));
		await page.goto(`${origin}/connections`);
		const logoPanel = page.getByRole('region', { name: 'Logo.dev logos' });
		const logoKey = logoPanel.getByLabel('Logo.dev publishable key');
		const badKey = await page.request.post(logoApi, {
			headers: { origin },
			data: { action: 'save', apiKey: 'sk_secret-key-fixture' }
		});
		expect(badKey.status()).toBe(400);
		await logoKey.fill(firstKey);
		await logoPanel.getByRole('button', { name: 'Save Logo.dev key' }).click();
		await expect(logoPanel.getByRole('status')).toHaveText('Logo.dev key saved.');
		await expect(logoKey).toHaveValue('');
		await page.reload();
		await expect(logoKey).toHaveValue('');
		expect(await page.content()).not.toContain(firstKey);
		await logoKey.fill(replacement);
		await logoPanel.getByRole('button', { name: 'Replace Logo.dev key' }).click();
		await expect(logoPanel.getByRole('status')).toHaveText('Logo.dev key saved.');
		const [logo] = await Promise.all([
			page.waitForRequest((request) =>
				request.url().startsWith('https://img.logo.dev/ticker/TEST?')
			),
			page.goto(`${origin}/discover?market=US`)
		]);
		expect(new URL(logo.url()).searchParams.get('token')).toBe(replacement);
		await page.goto(`${origin}/connections`);
		await logoPanel.getByRole('button', { name: 'Delete Logo.dev key' }).click();
		await expect(logoPanel.getByRole('status')).toHaveText('Logo.dev key deleted.');
		await page.goto(`${origin}/discover?market=US`);
		const companyLogo = page
			.locator('.company-row')
			.filter({ hasText: 'Imported Example' })
			.locator('.company-logo');
		await expect(companyLogo).toBeVisible();
		await expect(companyLogo.locator('img')).toHaveCount(0);
	});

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
	await expect(page.locator('.research-shell')).toBeVisible();
	await expect(
		page.locator('.research-sidebar').getByRole('link', { name: 'データ管理' })
	).toBeVisible();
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
	await expect(page).toHaveURL(origin + '/today');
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

	await test.step('preview and confirm owner CSV prices before browsing their chart', async () => {
		for (const action of ['preview', 'commit']) {
			const endpoint = `${origin}${csvApi}/${action}`;
			const foreign = await page.request.post(endpoint, {
				headers: { origin: 'https://untrusted.invalid' }
			});
			expect(foreign.status()).toBe(403);
			const missing = await page.request.post(endpoint);
			expect(missing.status()).toBe(403);
			for (const response of [foreign, missing])
				expect(response.headers()['cache-control']).toContain('no-store');
		}
		await page.goto(`${origin}/market-data`);
		await expect(page.locator('.research-shell')).toBeVisible();
		await expect(
			page.locator('.research-sidebar').getByRole('link', { name: 'データ管理' })
		).toBeVisible();
		await page.getByRole('link', { name: 'Import CSV', exact: true }).click();
		await expect(page).toHaveURL(origin + csvPath);
		await page.getByRole('combobox', { name: /^Market/ }).selectOption('JP');
		await page.getByRole('combobox', { name: /^Exchange \(MIC\)/ }).selectOption('XTKS');
		await page.getByRole('combobox', { name: /^Asset/ }).selectOption('stock');
		await page.getByRole('combobox', { name: /^OHLC price basis/ }).selectOption('raw');
		await page.getByRole('button', { name: 'CSV file', exact: true }).setInputFiles({
			name: 'synthetic-daily-prices.csv',
			mimeType: 'text/csv',
			buffer: Buffer.from(
				'symbol,date,open,high,low,close\nCSVTEST,2026-04-01,100,103,98,102\nCSVTEST,2026-04-02,102,105,101,104\n'
			)
		});
		const [preview] = await Promise.all([
			page.waitForResponse(`${origin}${csvApi}/preview`),
			page.getByRole('button', { name: 'Preview CSV', exact: true }).click()
		]);
		expect(preview.status()).toBe(200);
		expect(preview.headers()['cache-control']).toContain('no-store');
		await expect(page.getByRole('heading', { name: 'CSV preview' })).toBeVisible();
		await expect(page.getByText('CSVTEST', { exact: true }).first()).toBeVisible();
		const searchPath = `${origin}/market-data?source=csv&q=CSVTEST`;
		const before = await page.request.get(searchPath);
		expect(before.status()).toBe(200);
		expect(await before.text()).not.toMatch(/href="[^"]*\/market-data\/csv\/[^"<>]+"/);
		const confirm = page.getByRole('button', { name: 'Confirm CSV import' });
		await expect(confirm).toBeDisabled();
		await page.getByLabel('I confirm that this file may be stored in this installation.').check();
		const [commit] = await Promise.all([
			page.waitForResponse(`${origin}${csvApi}/commit`),
			confirm.click()
		]);
		expect(commit.status()).toBe(200);
		expect(commit.headers()['cache-control']).toContain('no-store');
		await expect(page.getByRole('heading', { name: 'Import receipt' })).toBeVisible();
		await page.getByRole('link', { name: 'Imported series' }).click();
		await expect(page.getByLabel('Data source')).toHaveValue('csv');
		await page.getByRole('searchbox', { name: 'Symbol or name' }).fill('CSVTEST');
		await page.getByRole('button', { name: 'Search', exact: true }).click();
		await expect(page).toHaveURL(
			(url) => url.searchParams.get('source') === 'csv' && url.searchParams.get('q') === 'CSVTEST'
		);
		await page.getByRole('link', { name: /CSVTEST.*Owner CSV/ }).click();
		await expect(page).toHaveURL(/\/market-data\/csv\//);
		await expect(page.getByRole('heading', { name: 'CSVTEST' })).toBeVisible();
		await expect(page.getByRole('heading', { name: 'CSV price history' })).toBeVisible();
		await expect(
			page.getByRole('img', { name: 'Daily price chart' }).locator('canvas').first()
		).toBeVisible();
		const chart = await page.request.get(page.url());
		expect(chart.headers()['cache-control']).toContain('no-store');
	});

	await test.step('show saved collection status without synthetic collection controls', async () => {
		for (const [path, heading, button, action] of [
			[backfillPath, 'Historical backfill', 'Preview backfill', 'preview'],
			[topixPath, 'TOPIX readiness', 'Start TOPIX backfill', 'start'],
			[recoveryPath, 'Daily collection recovery', /^Replay/, 'replay']
		] as const) {
			await page.goto(origin + path);
			await expect(page.getByRole('heading', { name: heading })).toBeVisible();
			await expect(page.getByRole('button', { name: button })).toHaveCount(0);
			const response = await page.request.post(origin + path + '?/' + action, {
				headers: { origin, accept: 'text/html' },
				form: { jobId: recoveryJob, generation: '0' }
			});
			expect(response.status()).toBe(409);
		}
		await page.goto(origin + topixPath);
		await expect(
			page.getByRole('region', { name: 'Benchmark readiness' }).getByText('Native J-Quants history')
		).toBeVisible();
	});

	await test.step('manage US stocks and indices in the owner watchlist', async () => {
		await page.goto(origin + '/market-data');
		await page.getByRole('link', { name: 'Watchlist' }).click();
		await expect(page.getByRole('heading', { name: 'Watchlist' })).toBeVisible();
		await page.waitForLoadState('networkidle', { timeout: 10_000 });
		const provider = page.getByLabel('Market and provider');
		const symbols = page.getByRole('textbox', { name: 'Symbols', exact: true });
		await expect(provider).toHaveValue('jquants', { timeout: 5_000 });
		await provider.selectOption('eodhd');
		await symbols.fill('SOX.INDX, AAPL.US, AAPL');
		await expect(provider).toHaveValue('eodhd');
		await expect(symbols).toHaveValue('SOX.INDX, AAPL.US, AAPL');
		const [added] = await Promise.all([
			page.waitForResponse(
				(response) =>
					response.request().method() === 'POST' &&
					new URL(response.url()).pathname === '/market-data/watchlist',
				{ timeout: 15_000 }
			),
			page.getByRole('button', { name: 'Add symbols' }).click()
		]);
		expect(added.status()).toBe(200);
		expect(new URLSearchParams(added.request().postData() ?? '').get('provider')).toBe('eodhd');
		expect(new URLSearchParams(added.request().postData() ?? '').get('symbols')).toBe(
			'SOX.INDX, AAPL.US, AAPL'
		);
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
		const seeded = await page.request.post(origin + '/market-data/watchlist?/add', {
			headers: { origin },
			form: { provider: 'jquants', symbols: '99990, 99880, 706A0' }
		});
		expect(seeded.status()).toBe(200);
		await page.goto(origin + '/market-data/watchlist');
		await expect(page.getByRole('row', { name: /99990/ })).toBeVisible();
		await expect(
			page.getByRole('region', { name: 'Daily scans' }).getByText('Synthetic', { exact: true })
		).toHaveCount(0);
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
		const date = ranking.getByLabel('Ranking trading date');
		await date.fill(firstSession);
		await ranking.getByRole('button', { name: 'Apply filter' }).click();
		await page.waitForURL((url) => url.searchParams.get('date') === firstSession);
		const firstPage = new URL(page.url());
		const pagination = ranking.getByRole('navigation', { name: 'Ranking pages' });
		await expect(ranking.getByRole('row', { name: /81230/ })).toHaveCount(0);
		await pagination.getByRole('link', { name: 'Next page' }).click();
		await expect(
			ranking.getByRole('row', { name: /81230/ }).getByRole('cell', { name: '26', exact: true })
		).toBeVisible();
		const secondPage = new URL(page.url());
		expect(secondPage.searchParams.get('rankingRun')).toMatch(/^[a-f0-9]{64}$/);
		expect(secondPage.searchParams.get('rankingAfter')).toBe('25');
		for (const key of ['date', 'preparation', 'run']) {
			expect(secondPage.searchParams.get(key)).toBe(firstPage.searchParams.get(key));
		}
		await expect(ranking.getByRole('row', { name: /99990/ })).toHaveCount(0);
		await pagination.getByRole('link', { name: 'Previous page' }).click();
		await expect(ranking.getByRole('row', { name: /99990/ })).toBeVisible();
		const previousPage = new URL(page.url());
		expect(previousPage.searchParams.get('rankingRun')).toBe(
			secondPage.searchParams.get('rankingRun')
		);
		expect(previousPage.searchParams.get('rankingBefore')).toBe('26');

		await ranking.getByLabel('Direction').selectOption('bear');
		await ranking.getByRole('button', { name: 'Apply filter' }).click();
		await expect(ranking.getByRole('row', { name: /99990/ })).toHaveCount(0);
		const bearish = ranking.getByRole('row', { name: /99880/ });
		await expect(bearish.getByRole('cell', { name: '2', exact: true })).toBeVisible();
		await expect(bearish).toContainText('Bearish');
		expect(new URL(page.url()).searchParams.has('rankingRun')).toBe(false);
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

	await test.step('inspect and retry an exact private watchlist run in the journal', async () => {
		await page.getByRole('link', { name: 'Run journal', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Run journal' })).toBeVisible();
		const publication = page.getByRole('region', { name: 'Current publication' });
		await expect(publication.getByText(firstSession, { exact: true })).toBeVisible();
		const publishedLink = publication.getByRole('link', { name: 'View published ranking' });
		expect(
			new URL((await publishedLink.getAttribute('href')) ?? '', origin).searchParams.get('date')
		).toBe(firstSession);

		const runs = page.getByRole('region', { name: 'Recent runs' });
		for (const unrelatedRun of [completedAnalysisRun, failedAnalysisRun]) {
			await expect(runs.locator(`a[href*="run=${unrelatedRun}"]`)).toHaveCount(0);
			const deniedRun = await page.request.get(
				`${origin}${watchlistRunsPath}?run=${unrelatedRun}`,
				{ maxRedirects: 0 }
			);
			expect(deniedRun.status()).toBe(404);
		}
		await runs.getByLabel('Run status').selectOption('partial');
		await page.getByRole('button', { name: 'Apply filter', exact: true }).click();
		await page.waitForURL((url) => url.searchParams.get('status') === 'partial');
		const requestedRun = runs.locator(`a[href*="run=${partialWatchlistRun}"]`);
		await expect(requestedRun).toHaveText('View details');
		await requestedRun.click();
		const selectedRunUrl = (url: URL) =>
			url.pathname === watchlistRunsPath &&
			url.searchParams.get('run') === partialWatchlistRun &&
			url.searchParams.get('status') === 'partial';
		await expect(page).toHaveURL(selectedRunUrl);
		const details = page.getByRole('region', { name: 'Run details' });
		await expect(details.getByText(lastSession, { exact: true })).toBeVisible();
		await expect(details.getByRole('heading', { name: 'Instrument failures' })).toBeVisible();
		const failure = details.getByRole('row', { name: /99880/ });
		await expect(failure).toContainText('Invalid feature input');
		const retry = details.getByRole('button', { name: 'Retry run' });
		const retryForm = retry.locator('xpath=ancestor::form');
		await expect(retryForm.locator('input[name="expectedAttempt"]')).toHaveValue('2');
		const action = await retryForm.getAttribute('action');
		const actionUrl = new URL(action ?? '', page.url());
		expect(actionUrl.pathname).toBe(watchlistRunsPath);
		expect(actionUrl.searchParams.has('/retry')).toBe(true);
		const foreign = await page.request.post(actionUrl.toString(), {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { runKey: partialWatchlistRun, expectedAttempt: '2' },
			maxRedirects: 0
		});
		expect(foreign.status()).toBe(403);
		const stale = await page.request.post(actionUrl.toString(), {
			headers: { origin, accept: 'text/html' },
			form: { runKey: partialWatchlistRun, expectedAttempt: '1' },
			maxRedirects: 0
		});
		expect(stale.status()).toBe(409);
		await page.reload();
		await expect(details.getByText('Partial', { exact: true })).toBeVisible();
		await expect(failure).toContainText('Invalid feature input');
		await retry.click();
		await expect(details.getByText('Queued', { exact: true })).toBeVisible();
		await expect(page).toHaveURL(selectedRunUrl);
		await expect(publication.getByText(firstSession, { exact: true })).toBeVisible();
	});

	await test.step('keep saved rankings available without offline mock research', async () => {
		const route = '/market-data/watchlist/analysis';
		await page.goto(origin + route + '?date=' + firstSession);
		await expect(page.getByRole('region', { name: 'Published watchlist ranking' })).toBeVisible();
		await expect(page.getByRole('region', { name: 'Offline mock research' })).toHaveCount(0);
		for (const name of ['researchSettings', 'researchReview']) {
			const retired = await page.request.post(origin + route + '?/' + name, {
				headers: { origin, accept: 'text/html' },
				form: {}
			});
			expect(retired.status()).toBe(404);
		}
		const nextOutcome = page
			.getByRole('navigation', { name: 'Signal outcome pages' })
			.getByRole('link', { name: 'Next page' });
		const ranking = new URL((await nextOutcome.getAttribute('href')) ?? '', origin);
		ranking.searchParams.delete('outcomesAfter');
		await page.goto(ranking.toString());
	});

	await test.step('inspect hypothetical horizons and advance saved outcomes with the owner session', async () => {
		const initial = new URL(page.url());
		const runKey = initial.searchParams.get('rankingRun') ?? '';
		expect(runKey).toMatch(/^[a-f0-9]{64}$/);
		const outcomes = page.getByRole('region', { name: 'Hypothetical signal outcomes' });
		const lastSignal = outcomes.getByText(/99990.*20-session breakout.*Bullish/);
		const firstSignal = outcomes.getByText(/81000.*20-session breakout.*Bullish/);
		const pagination = outcomes.getByRole('navigation', { name: 'Signal outcome pages' });
		await expect(firstSignal).toBeVisible();
		await expect(lastSignal).toHaveCount(0);
		await pagination.getByRole('link', { name: 'Next page' }).click();
		await expect(lastSignal).toBeVisible();
		await expect(firstSignal).toHaveCount(0);
		await pagination.getByRole('link', { name: 'Previous page' }).click();
		await expect(firstSignal).toBeVisible();
		await page.waitForURL((url) => url.searchParams.has('outcomesBefore'));
		await pagination.getByRole('link', { name: 'Next page' }).click();
		await page.waitForURL((url) => url.searchParams.has('outcomesAfter'));
		await lastSignal.click();
		const pinned = new URL(page.url());
		expect(pinned.searchParams.get('rankingRun')).toBe(runKey);
		for (const key of ['date', 'direction', 'preparation', 'run']) {
			expect(pinned.searchParams.get(key)).toBe(initial.searchParams.get(key));
		}
		const unpinned = new URL(pinned);
		unpinned.searchParams.delete('rankingRun');
		expect((await page.request.get(unpinned.toString())).status()).toBe(400);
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

		await Promise.all([
			page.waitForEvent('domcontentloaded'),
			outcomes.getByRole('button', { name: 'Check one pending outcome' }).click()
		]);
		await expect(outcomes.getByRole('alert')).toHaveCount(0);
		await lastSignal.click();
		await expect(
			table
				.getByText(/Waiting for (the price verification window|scheduled trading sessions)\./)
				.first()
		).toBeVisible();
		const updated = new URL(page.url());
		expect(updated.hash).toBe('#watchlist-outcomes');
		for (const key of ['date', 'rankingRun', 'outcomesAfter']) {
			expect(updated.searchParams.get(key)).toBe(pinned.searchParams.get(key));
		}
		await chooseResearchPreference(page, '日本語');
		const localizedOutcomes = page.getByRole('region', { name: 'シグナルの仮想成績' });
		await expect(
			localizedOutcomes
				.getByRole('navigation', { name: 'シグナルの仮想成績のページ' })
				.getByRole('link', { name: '前のページ' })
		).toBeVisible();
		await chooseResearchPreference(page, 'English');
	});

	await test.step('compare first-published signals and reopen the saved report', async () => {
		await page.getByRole('link', { name: 'Signal comparison' }).click();
		await expect(page.getByRole('heading', { name: 'Signal comparison' })).toBeVisible();
		const date = comparisonPublicationDate;
		const asOf = comparisonCutoffJst;
		const crossOrigin = await page.request.post(origin + comparisonPath + '?/run', {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: {
				from: date,
				to: date,
				asOf,
				direction: 'all',
				scoreThreshold: '80',
				costBps: '10',
				slippageBps: '5'
			},
			maxRedirects: 0
		});
		expect(crossOrigin.status()).toBe(403);
		expect((await page.request.get(origin + reportPath)).status()).toBe(404);
		await page.waitForLoadState('networkidle');

		const from = page.getByLabel('First publication from', { exact: true });
		const to = page.getByLabel('First publication to', { exact: true });
		const cutoff = page.getByLabel('Results as of (JST)', { exact: true });
		const scoreThreshold = page.getByLabel('Score threshold', { exact: true });
		await from.fill('2026-07-31');
		await to.fill(date);
		await cutoff.fill(asOf);
		await scoreThreshold.fill('80');
		await expect(from).toHaveValue('2026-07-31');
		await expect(to).toHaveValue(date);
		await expect(cutoff).toHaveValue(/2026-08-08T18:00(?::00)?$/);
		await expect(scoreThreshold).toHaveValue('80');
		const [comparisonResponse] = await Promise.all([
			page.waitForResponse(
				(response) =>
					response.request().method() === 'POST' &&
					new URL(response.url()).pathname === comparisonPath
			),
			page.getByRole('button', { name: 'Run comparison', exact: true }).click()
		]);
		expect(comparisonResponse.status()).toBe(303);
		await expect(page).toHaveURL(
			(url) =>
				url.pathname === comparisonPath &&
				/^[a-f0-9]{64}$/.test(url.searchParams.get('report') ?? '')
		);
		const saved = page.url();
		const report = page.getByRole('table', { name: 'Comparison results' });
		const allTriggersHeader = report.getByRole('columnheader', {
			name: /All triggers \d+ events?/
		});
		const scoredHeader = report.getByRole('columnheader', {
			name: /Trigger \+ score \d+ events?/
		});
		await expect(allTriggersHeader).toBeVisible();
		await expect(scoredHeader).toBeVisible();
		const allTriggersCount = Number(
			(await allTriggersHeader.innerText()).match(/(\d+)\s+events?/)?.[1]
		);
		const scoredCount = Number((await scoredHeader.innerText()).match(/(\d+)\s+events?/)?.[1]);
		expect(allTriggersCount).toBeGreaterThan(0);
		expect(scoredCount).toBeGreaterThan(0);
		expect(scoredCount).toBeLessThan(allTriggersCount);
		const mockColumn = report.getByRole('columnheader', {
			name: /Trigger \+ score \+ AI/
		});
		await expect(mockColumn).toHaveCount(0);
		const performance = page.getByRole('region', { name: 'Performance', exact: true });
		const distribution = performance.getByRole('table', {
			name: 'Net return distribution',
			exact: true
		});
		await expect(distribution.getByRole('row', { name: /^All triggers/ })).toBeVisible();
		const monthly = performance.getByRole('table', { name: 'Monthly results (JST)', exact: true });
		await expect(monthly.getByRole('row', { name: /2026-07.*No matching events/ })).toBeVisible();
		const rule = performance.getByLabel('Rule', { exact: true });
		const holding = performance.getByLabel('Holding period', { exact: true });
		await rule.selectOption('momentum');
		await holding.selectOption('60');
		await performance.getByRole('button', { name: 'Apply filters', exact: true }).click();
		await expect(page).toHaveURL(
			(url) =>
				url.searchParams.get('report') === new URL(saved).searchParams.get('report') &&
				url.searchParams.get('performanceRule') === 'momentum' &&
				url.searchParams.get('performanceHorizon') === '60'
		);
		await expect(rule).toHaveValue('momentum');
		await expect(holding).toHaveValue('60');
		await expect(distribution.getByRole('row', { name: /^All triggers/ })).toBeVisible();
		await expect(distribution.getByText('+0.85%', { exact: true })).toHaveCount(0);
		const invalidRule = new URL(saved);
		invalidRule.searchParams.set('performanceRule', 'relative_strength');
		const fallback = await page.goto(invalidRule.href);
		expect(fallback?.headers()['cache-control']).toContain('no-store');
		await expect(performance.getByRole('alert')).toBeVisible();
		await expect(holding).toHaveValue('1');
		await page.goto(saved);
		const coverage = page.getByRole('region', { name: 'Offline mock review coverage' });
		await expect(coverage).toHaveCount(0);
		for (const label of [
			'1 trading session',
			'5 trading sessions',
			'20 trading sessions',
			'60 trading sessions'
		]) {
			await expect(report.getByRole('rowheader', { name: label, exact: true })).toBeVisible();
		}
		const savedResponse = await page.reload();
		expect(savedResponse?.headers()['cache-control']).toContain('no-store');
		await expect(page).toHaveURL(saved);
		await expect(mockColumn).toHaveCount(0);
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: 'シグナル比較' })).toBeVisible();
		await expect(
			page
				.getByRole('region', { name: 'パフォーマンス', exact: true })
				.getByRole('table', { name: '費用控除後のリターン分布', exact: true })
		).toBeVisible();
		await expect(
			page.getByRole('table', { name: '比較結果' }).getByRole('columnheader', {
				name: /AI（オフライン模擬）/
			})
		).toHaveCount(0);
		await expect(page).toHaveURL(saved);
		await chooseResearchPreference(page, 'English');
		await expect(page.getByRole('heading', { name: 'Signal comparison' })).toBeVisible();
		await chooseResearchPreference(page, 'Dark theme');
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		await chooseResearchPreference(page, 'Light theme');
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
		await expect(report).toBeVisible();
		await chooseResearchPreference(page, 'Dark theme');
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		const desktop = page.viewportSize();
		expect(desktop).not.toBeNull();
		if (desktop) {
			await page.setViewportSize({ width: 390, height: 844 });
			await expect(report).toBeVisible();
			const overflow = await report.evaluate((table) => ({
				page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				table: (table.parentElement?.scrollWidth ?? 0) - (table.parentElement?.clientWidth ?? 0)
			}));
			expect(overflow.page).toBe(0);
			expect(overflow.table).toBeGreaterThan(0);
			await page.setViewportSize(desktop);
		}
		await page.goto(origin + '/market-data/watchlist/analysis?date=' + firstSession);
	});

	await test.step('inspect the captured historical roster at a known cutoff', async () => {
		await page.getByRole('link', { name: 'Historical roster', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Historical roster' })).toBeVisible();
		const tradingDate = page.getByLabel('Trading date', { exact: true });
		const cutoff = page.getByLabel('Recorded by (JST)', { exact: true });
		const load = page.getByRole('button', { name: 'Show roster' });
		await tradingDate.fill(lastSession);
		await cutoff.fill(lastSession + 'T17:00');
		await load.click();
		await expect(page.getByText('No complete, indexed master', { exact: false })).toBeVisible();
		await cutoff.fill(lastSession + 'T18:00');
		await load.click();
		await expect(page).toHaveURL(
			(url) =>
				url.pathname === historicalRosterPath && url.searchParams.get('session') === lastSession
		);
		const roster = page.getByRole('table', { name: 'Recorded J-Quants master' });
		await expect(roster.getByRole('row', { name: /706A0.*Recorded/ })).toBeVisible();
		await expect(roster.getByRole('row', { name: /707A0.*Unavailable/ })).toBeVisible();
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: '過去の銘柄マスター' })).toBeVisible();
		await expect(page.getByRole('row', { name: /707A0.*取得記録なし/ })).toBeVisible();
		await chooseResearchPreference(page, 'English');
		await expect(roster).toBeVisible();
		await page.goto(origin + '/market-data/watchlist/analysis?date=' + firstSession);
	});

	await test.step('review stored delivery history without mock delivery controls', async () => {
		const alerts = '/market-data/watchlist/analysis/alerts';
		await page.getByRole('link', { name: 'Alert journal' }).click();
		await expect(page).toHaveURL(origin + alerts);
		await expect(page.getByRole('heading', { name: 'Watchlist alert journal' })).toBeVisible();
		await expect(page.getByRole('region', { name: 'Mock delivery settings' })).toHaveCount(0);
		const digests = page.getByRole('region', { name: 'Daily digest history' });
		await expect(digests.getByRole('option', { name: 'Mock', exact: true })).toHaveCount(0);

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
		const retired = await page.request.post(origin + alerts + '?/settings', {
			headers: { origin, accept: 'text/html' },
			form: { enabled: 'true', dailyLimit: '12' }
		});
		expect(retired.status()).toBe(404);
		const digestTable = digests.getByRole('table', { name: 'Daily digest history' });
		await expect(digestTable.getByRole('row', { name: /Accepted by Discord/ })).toContainText(
			'synthetic-digest-receipt'
		);
		await expect(digestTable.getByRole('cell', { name: '3', exact: true })).toBeVisible();
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: 'ウォッチリスト通知履歴' })).toBeVisible();
		await expect(page.getByRole('heading', { name: '日次ダイジェスト履歴' })).toBeVisible();
		await chooseResearchPreference(page, 'English');
	});

	await test.step('find a symbol from a completed Japan scan and open its chart', async () => {
		await page.goto(origin + '/market-data?source=native&q=706A');
		await expect(page.getByRole('searchbox', { name: 'Symbol or name' })).toHaveValue('706A');
		await expect(page.getByRole('link', { name: /AAPL.*Apple Inc\./ })).toHaveCount(0);
		await page.getByRole('link', { name: /706A0.*Synthetic JP Daily Scan/ }).click();
		await expect(page.getByRole('heading', { name: 'Synthetic JP Daily Scan' })).toBeVisible();
		await expect(page.getByText(scheduledSymbol, { exact: true })).toBeVisible();
		await expect(page.getByText('日本市場 · XTKS')).toBeVisible();
		await expect(page.getByRole('heading', { name: '株価の推移' })).toBeVisible();
		await expect(page.getByText('比較できる価格履歴は1取引日のみです。')).toBeVisible();
	});

	let runWithoutBenchmark: string | null = null;
	await test.step('queue an offline analysis for the selected Japanese trading date', async () => {
		await page.goto(origin + '/market-data/jquants:99990?maintenance=1');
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

	await test.step('configures Discord without exposing the webhook or sending on localhost', async () => {
		const url = origin + '/market-data/watchlist/analysis/alerts';
		await page.goto(url);
		const settings = page.getByRole('region', { name: 'Discord delivery settings', exact: true });
		const journal = page.getByRole('region', { name: 'Discord delivery history', exact: true });
		const secret = 'synthetic-trendivis-browser-webhook-token';
		const webhook = `https://discord.com/api/webhooks/123456789012345678/${secret}`;
		const denied = await page.request.post(`${url}?/discordSave`, {
			headers: { origin: 'https://untrusted.invalid' },
			form: { webhookUrl: webhook },
			maxRedirects: 0
		});
		expect(denied.status()).toBe(403);
		await expect(settings.getByText('No webhook saved', { exact: true })).toBeVisible();
		const credential = settings.getByLabel('Discord webhook URL', { exact: true });
		await credential.fill(webhook);
		await settings.getByRole('button', { name: 'Save webhook', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Discord webhook saved.');
		await expect(credential).toHaveValue('');
		const initial = await page.reload();
		expect(initial?.headers()['cache-control']).toContain('no-store');
		expect(await page.content()).not.toContain(secret);
		const enable = settings.getByRole('checkbox', { name: 'Enable Discord delivery', exact: true });
		const consent = settings.getByRole('checkbox', {
			name: 'Allow sending selected signal details to Discord',
			exact: true
		});
		await expect(enable).not.toBeChecked();
		await consent.check();
		await enable.check();
		await settings
			.getByRole('spinbutton', { name: 'Daily Discord delivery limit', exact: true })
			.fill('7');
		await settings
			.getByRole('button', { name: 'Save Discord delivery settings', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Discord delivery settings saved.');
		await expect(settings.getByText('Discord delivery enabled', { exact: true })).toBeVisible();
		await expect(
			journal.getByText('No Discord delivery attempts have been recorded yet.', { exact: true })
		).toBeVisible();
		await expect(
			journal.getByRole('button', { name: 'Advance Discord delivery', exact: true })
		).toHaveCount(0);
		const manual = await page.request.post(`${url}?/discordAdvance`, {
			headers: { origin },
			maxRedirects: 0
		});
		expect(manual.status()).toBeGreaterThanOrEqual(400);
		await credential.fill(webhook + '-replacement');
		await settings.getByRole('button', { name: 'Replace webhook', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Discord webhook saved.');
		await expect(settings.getByText('Discord delivery paused', { exact: true })).toBeVisible();
		await expect(consent).not.toBeChecked();
		expect(await page.content()).not.toContain(secret);
		await settings.getByRole('button', { name: 'Remove webhook', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Discord webhook removed.');
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: 'Discord 配信設定' })).toBeVisible();
		await chooseResearchPreference(page, 'English');
		await page.goto(origin + '/market-data/watchlist/analysis?date=' + firstSession);
	});
	await test.step('keeps Telegram credentials write-only and pauses delivery when the destination changes', async () => {
		const url = origin + '/market-data/watchlist/analysis/alerts';
		await page.goto(url);
		const settings = page.getByRole('region', { name: 'Telegram delivery settings', exact: true });
		const journal = page.getByRole('region', { name: 'Telegram delivery history', exact: true });
		const token = '1234567890:synthetic_trendivis_telegram_token_value';
		const chatId = '-1008493617931';
		const tokenInput = settings.getByLabel('Telegram bot token', { exact: true });
		const chatInput = settings.getByLabel('Telegram chat ID', { exact: true });
		const denied = await page.request.post(`${url}?/telegramSave`, {
			headers: { origin: 'https://untrusted.invalid' },
			form: { botToken: token, chatId },
			maxRedirects: 0
		});
		expect(denied.status()).toBe(403);
		await expect(tokenInput).toHaveValue('');
		await expect(chatInput).toHaveValue('');
		await tokenInput.fill(token);
		await chatInput.fill(chatId);
		await settings.getByRole('button', { name: 'Save Telegram destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Telegram destination saved.');
		await expect(tokenInput).toHaveValue('');
		await expect(chatInput).toHaveValue('');
		const response = await page.reload();
		expect(response?.headers()['cache-control']).toContain('no-store');
		const content = await page.content();
		expect(content).not.toContain(token);
		expect(content).not.toContain(chatId);
		const enable = settings.getByRole('checkbox', {
			name: 'Enable Telegram delivery',
			exact: true
		});
		const consent = settings.getByRole('checkbox', {
			name: 'Allow sending selected signal details to Telegram',
			exact: true
		});
		await expect(enable).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		await consent.check();
		await enable.check();
		await settings
			.getByRole('spinbutton', { name: 'Daily Telegram delivery limit', exact: true })
			.fill('3');
		await settings
			.getByRole('button', { name: 'Save Telegram delivery settings', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Telegram delivery settings saved.');
		await expect(
			journal.getByText('No Telegram delivery attempts have been recorded yet.', { exact: true })
		).toBeVisible();
		await expect(
			journal.getByRole('button', { name: 'Advance Telegram delivery', exact: true })
		).toHaveCount(0);
		const manual = await page.request.post(`${url}?/telegramAdvance`, {
			headers: { origin, accept: 'text/html' },
			form: { advance: 'true' },
			maxRedirects: 0
		});
		expect(manual.status()).toBe(409);
		const oldGeneration = await settings.locator('input[name=credentialVersion]').inputValue();
		await tokenInput.fill(token);
		await chatInput.fill('1008639175');
		await settings
			.getByRole('button', { name: 'Replace Telegram destination', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Telegram destination saved.');
		await expect(enable).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		const staleSettings = await page.request.post(`${url}?/telegramPolicy`, {
			headers: { origin, accept: 'text/html' },
			form: {
				enabled: 'true',
				sharingAllowed: 'true',
				dailyLimit: '3',
				credentialVersion: oldGeneration
			},
			maxRedirects: 0
		});
		expect(staleSettings.status()).toBe(409);
		expect(await staleSettings.text()).toContain('The destination changed.');
		await page.reload();
		await expect(enable).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		await settings
			.getByRole('button', { name: 'Remove Telegram destination', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Telegram destination removed.');
		await chooseResearchPreference(page, '日本語');
		await expect(
			page.getByRole('region', { name: 'Telegram 配信設定', exact: true })
		).toBeVisible();
		await expect(
			page.getByRole('region', { name: 'Telegram 配信履歴', exact: true })
		).toBeVisible();
		await chooseResearchPreference(page, 'English');
	});
	await test.step('keeps email addresses write-only and requires a binding to send', async () => {
		const url = origin + '/market-data/watchlist/analysis/alerts';
		await page.goto(url);
		const settings = page.getByRole('region', { name: 'Email delivery settings', exact: true });
		const history = page.getByRole('region', { name: 'Email delivery history', exact: true });
		const from = 'synthetic-sender@trendivis-test.invalid';
		const to = 'synthetic-recipient@trendivis-test.invalid';
		const sender = settings.getByLabel('Sender email address', { exact: true });
		const recipient = settings.getByLabel('Recipient email address', { exact: true });
		const denied = await page.request.post(`${url}?/emailSave`, {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { from, to },
			maxRedirects: 0
		});
		expect(denied.status()).toBe(403);
		await expect(sender).toHaveAttribute('type', 'password');
		await expect(recipient).toHaveAttribute('type', 'password');
		await sender.fill(from);
		await recipient.fill(to);
		await settings.getByRole('button', { name: 'Save email destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Email destination saved.');
		await expect(sender).toHaveValue('');
		await expect(recipient).toHaveValue('');
		const response = await page.reload();
		expect(response?.headers()['cache-control']).toContain('no-store');
		const content = await page.content();
		expect(content).not.toContain(from);
		expect(content).not.toContain(to);
		const enabled = settings.getByRole('checkbox', { name: 'Enable email delivery', exact: true });
		const consent = settings.getByRole('checkbox', {
			name: 'Allow sending selected signal details by email',
			exact: true
		});
		await expect(enabled).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		await consent.check();
		await enabled.check();
		await settings
			.getByRole('spinbutton', { name: 'Daily email delivery limit', exact: true })
			.fill('4');
		await settings
			.getByRole('button', { name: 'Save email delivery settings', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Email delivery settings saved.');
		await expect(
			page.getByText('Email delivery requires the Cloudflare WATCHLIST_EMAIL binding.', {
				exact: true
			})
		).toBeVisible();
		await expect(
			history.getByText('No email delivery attempts have been recorded yet.', { exact: true })
		).toBeVisible();
		await expect(
			history.getByRole('button', { name: 'Advance email delivery', exact: true })
		).toHaveCount(0);
		const advance = await page.request.post(`${url}?/emailAdvance`, {
			headers: { origin, accept: 'text/html' },
			form: { advance: 'true' },
			maxRedirects: 0
		});
		expect(advance.status()).toBe(409);
		const oldGeneration = await settings.locator('input[name=credentialVersion]').inputValue();
		await sender.fill(from);
		await recipient.fill('synthetic-replacement@trendivis-test.invalid');
		await settings.getByRole('button', { name: 'Replace email destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Email destination saved.');
		await expect(enabled).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		const stale = await page.request.post(`${url}?/emailPolicy`, {
			headers: { origin, accept: 'text/html' },
			form: {
				enabled: 'true',
				sharingAllowed: 'true',
				dailyLimit: '4',
				credentialVersion: oldGeneration
			},
			maxRedirects: 0
		});
		expect(stale.status()).toBe(409);
		await settings.getByRole('button', { name: 'Remove email destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Email destination removed.');
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('region', { name: 'メール配信設定', exact: true })).toBeVisible();
		await expect(page.getByRole('region', { name: 'メール配信履歴', exact: true })).toBeVisible();
		await chooseResearchPreference(page, 'English');
	});
	await test.step('keeps the webhook signing key write-only and limits delivery to the installation receiver', async () => {
		const url = origin + '/market-data/watchlist/analysis/alerts';
		await page.goto(url);
		const settings = page.getByRole('region', { name: 'Webhook delivery settings', exact: true });
		const history = page.getByRole('region', { name: 'Webhook delivery history', exact: true });
		const target = settings.getByLabel('Webhook target', { exact: true });
		const signingKey = settings.getByLabel('Webhook signing key', { exact: true });
		const secret = randomBytes(32).toString('base64url');
		await expect(signingKey).toHaveAttribute('type', 'password');
		const denied = await page.request.post(`${url}?/webhookSave`, {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { target: webhookTarget, secret },
			maxRedirects: 0
		});
		expect(denied.status()).toBe(403);
		for (const invalidTarget of ['https://other-receiver.invalid/signals', 'another-receiver']) {
			const invalid = await page.request.post(`${url}?/webhookSave`, {
				headers: { origin, accept: 'text/html' },
				form: { target: invalidTarget, secret },
				maxRedirects: 0
			});
			expect(invalid.status()).toBe(400);
			expect(await invalid.text()).not.toContain(secret);
		}
		await target.fill(webhookTarget);
		await signingKey.fill(secret);
		await settings.getByRole('button', { name: 'Save webhook destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Webhook destination saved.');
		await expect(target).toHaveValue('');
		await expect(signingKey).toHaveValue('');
		const response = await page.reload();
		expect(response?.headers()['cache-control']).toContain('no-store');
		expect(await page.content()).not.toContain(secret);
		const enabled = settings.getByRole('checkbox', {
			name: 'Enable webhook delivery',
			exact: true
		});
		const consent = settings.getByRole('checkbox', {
			name: 'Allow sending selected signal details to the webhook receiver',
			exact: true
		});
		await expect(enabled).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		await consent.check();
		await enabled.check();
		await settings
			.getByRole('spinbutton', { name: 'Daily webhook delivery limit', exact: true })
			.fill('4');
		await settings
			.getByRole('button', { name: 'Save webhook delivery settings', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Webhook delivery settings saved.');
		await expect(
			settings.getByText(
				'Webhook delivery requires the Cloudflare WATCHLIST_WEBHOOK_RECEIVER binding and a configured target.',
				{ exact: true }
			)
		).toBeVisible();
		await expect(
			history.getByText('No webhook delivery attempts have been recorded yet.', { exact: true })
		).toBeVisible();
		await expect(
			history.getByRole('button', { name: 'Advance webhook delivery', exact: true })
		).toHaveCount(0);
		const advance = await page.request.post(`${url}?/webhookAdvance`, {
			headers: { origin, accept: 'text/html' },
			form: { advance: 'true' },
			maxRedirects: 0
		});
		expect(advance.status()).toBe(409);
		const oldGeneration = await settings.locator('input[name=credentialVersion]').inputValue();
		await target.fill(webhookTarget);
		await signingKey.fill(randomBytes(32).toString('base64url'));
		await settings
			.getByRole('button', { name: 'Replace webhook destination', exact: true })
			.click();
		await expect(settings.getByRole('status')).toHaveText('Webhook destination saved.');
		await expect(enabled).not.toBeChecked();
		await expect(consent).not.toBeChecked();
		const stale = await page.request.post(`${url}?/webhookPolicy`, {
			headers: { origin, accept: 'text/html' },
			form: {
				enabled: 'true',
				sharingAllowed: 'true',
				dailyLimit: '4',
				credentialVersion: oldGeneration
			},
			maxRedirects: 0
		});
		expect(stale.status()).toBe(409);
		await settings.getByRole('button', { name: 'Remove webhook destination', exact: true }).click();
		await expect(settings.getByRole('status')).toHaveText('Webhook destination removed.');
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('region', { name: 'Webhook 配信設定', exact: true })).toBeVisible();
		await expect(page.getByRole('region', { name: 'Webhook 配信履歴', exact: true })).toBeVisible();
		await chooseResearchPreference(page, 'English');
	});
	await test.step('confirms full split coverage and queues a stored US stock with SOX', async () => {
		const path = `/market-data/${usAnalysisStock.id}`;
		const url = `${origin}${path}/analysis`;
		const download = `${origin}${path}/analysis-input?session=${usAnalysisSession}`;
		await page.goto(origin + path + '?maintenance=1');
		await expect(
			page.getByRole('heading', { name: usAnalysisStock.symbol, exact: true })
		).toBeVisible();
		await page.getByRole('link', { name: 'Private offline analysis', exact: true }).click();
		await expect(page.getByLabel('Trading date')).toHaveValue(usAnalysisSession);
		const region = page.getByRole('region', { name: 'Split coverage for analysis', exact: true });
		await expect(region).toBeVisible();
		const benchmark = page.getByLabel('Benchmark (optional)');
		await expect(
			benchmark.getByRole('option', { name: 'PHLX Semiconductor Index (SOX)' })
		).toBeAttached();
		const unconfirmed = await page.request.get(download);
		expect(unconfirmed.status()).toBe(409);
		expect(await unconfirmed.json()).toMatchObject({ state: 'adjustment_unverified' });
		const standaloneIndex = await page.request.get(
			`${origin}/market-data/${usAnalysisBenchmark.id}/analysis`
		);
		expect(standaloneIndex.status()).toBe(404);
		const wrongMarket = await page.request.post(`${url}?/queue`, {
			headers: { origin, accept: 'text/html' },
			form: { session: usAnalysisSession, benchmarkId: topixId },
			maxRedirects: 0
		});
		expect(wrongMarket.status()).toBe(400);
		const observationOrder = await region.locator('input[name=observationOrder]').inputValue();
		const crossOrigin = await page.request.post(`${url}?/confirmSplitCoverage`, {
			headers: { origin: 'https://untrusted.invalid', accept: 'text/html' },
			form: { session: usAnalysisSession, confirmed: 'true', observationOrder },
			maxRedirects: 0
		});
		expect(crossOrigin.status()).toBe(403);
		await region
			.getByRole('checkbox', {
				name: 'I checked that the saved split observation covers the full analysis range'
			})
			.check();
		await region.getByRole('button', { name: 'Confirm split coverage', exact: true }).click();
		await expect(region.getByText('Split coverage confirmed.', { exact: true })).toBeVisible();
		const confirmed = await page.request.get(download);
		expect(confirmed.status(), confirmed.ok() ? undefined : await confirmed.text()).toBe(200);
		expect(confirmed.headers()['cache-control']).toContain('no-store');
		const stock = (await confirmed.json()).instruments[0];
		expect(stock.bars).toHaveLength(301);
		expect(stock.bars[0]).toMatchObject({
			close: 100,
			close_raw: 200,
			volume: null,
			volume_raw: null
		});
		await expect(benchmark.locator(`option[value="${usAnalysisBenchmark.id}"]`)).toHaveCount(1);
		const queued = await page.request.post(`${url}?/queue`, {
			headers: { origin, accept: 'text/html' },
			form: { session: usAnalysisSession, benchmarkId: usAnalysisBenchmark.id },
			maxRedirects: 0
		});
		expect(queued.status()).toBe(303);
		await page.goto(new URL(queued.headers().location, origin).toString());
		await expect(page.getByRole('status').filter({ hasText: /^Queued$/ })).toBeVisible();
		const runKey = new URL(page.url()).searchParams.get('run');
		expect(runKey).toMatch(/^[a-f0-9]{64}$/);
		await expect(page.getByLabel('Local worker command')).toHaveValue(
			`pnpm analysis:private --run ${runKey}`
		);
		const workerPath = `${origin}/api/v1/private-analysis/worker/${runKey}`;
		const headers = { authorization: `Bearer ${analysisWorkerKey}` };
		const claimed = await page.request.post(`${workerPath}/claim`, { headers, data: {} });
		expect(claimed.status()).toBe(200);
		const { leaseToken } = await claimed.json();
		const input = await page.request.post(`${workerPath}/input`, { headers, data: { leaseToken } });
		expect(input.status()).toBe(200);
		const { input: wire, manifestHash } = await input.json();
		expect(wire.calendar.at(-1)).toEqual({
			date: usAnalysisSession,
			closes_at: '2026-11-27T18:00:00.000Z'
		});
		expect(wire.benchmark_bars).toHaveLength(301);
		expect(wire.benchmark_bars.at(-1)).toMatchObject({
			instrument_id: usAnalysisBenchmark.id,
			volume: null
		});
		const image = process.env.TRENDIVIS_ARCHIVED_REPLAY_TEST_IMAGE;
		if (image) {
			const computed = await calculateLocalAnalysis(wire, await resolveLocalAnalysisImage(image));
			if (!computed || typeof computed !== 'object') throw new Error('Invalid Python result');
			const finish = await page.request.post(`${workerPath}/finish`, {
				headers,
				data: { ...computed, leaseToken, manifestHash }
			});
			expect(finish.status(), finish.ok() ? undefined : await finish.text()).toBe(200);
			await page.reload();
			await expect(page.getByRole('status').filter({ hasText: /^Complete$/ })).toBeVisible();
			const indicators = page.getByRole('region', { name: 'Indicators', exact: true });
			await expect(
				indicators
					.getByText('20-session relative strength (percentage points)', { exact: true })
					.locator('..')
					.locator('dd')
			).toHaveText(/^-?\d/);
			const scoring = page.getByRole('region', { name: 'Scores', exact: true });
			await expect(
				scoring.getByText(
					'Verified raw EODHD price and volume are unavailable for the liquidity check.'
				)
			).toBeVisible();
			await expect(scoring.getByRole('table')).toHaveCount(0);
			await chooseResearchPreference(page, '日本語');
			await expect(
				page.getByText('20取引日の相対パフォーマンス（ポイント）', { exact: true })
			).toBeVisible();
			await chooseResearchPreference(page, 'English');
		}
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
		await expect(benchmark.locator(`option[value="${topixId}"]`)).toHaveCount(1);
		const queue = (session: string) =>
			page.request.post(path + '?/queue', {
				headers: { origin, accept: 'text/html' },
				form: { session, benchmarkId: topixId },
				maxRedirects: 0
			});
		const unavailable = await queue(firstSession);
		expect(unavailable.status()).toBe(409);
		expect(await unavailable.text()).toContain(
			'Confirmed TOPIX history is needed for this trading date.'
		);
		const queued = await queue(lastSession);
		expect(queued.status()).toBe(303);
		await page.goto(new URL(queued.headers().location, origin).toString());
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
		await expect(page.getByRole('heading', { name: 'Market data', level: 1 })).toBeVisible();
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
		await expect(page).toHaveURL((url) => {
			const path = url.pathname.match(/^\/companies\/([^/]+)$/);
			return Boolean(
				path &&
				url.searchParams.get('from') === firstSession &&
				url.searchParams.get('to') === lastSession
			);
		});
		await expect(page.getByRole('region', { name: '株価の推移' })).toBeVisible();
		await page.goto(
			origin + `/market-data/${importedSymbol}?maintenance=1&from=${firstSession}&to=${lastSession}`
		);
		await expect(page.getByRole('heading', { name: 'AAPL' })).toBeVisible();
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
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: '価格履歴' })).toBeVisible();
		await expect(page.getByText(/Apple Inc\./)).toBeVisible();
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		await chooseResearchPreference(page, 'ライトテーマ');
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
	await test.step('find the archived SOX index through ordinary research search', async () => {
		await page.goto(origin + '/market-data?source=native&q=SOX');
		const persistentIndexLink = page
			.locator('.research-page-header')
			.getByRole('link', { name: '株価指数一覧' });
		await expect(persistentIndexLink).toHaveAttribute('href', '/market-data/indices');
		const catalogSearch = page.getByRole('link', { name: '指数アーカイブで検索' });
		await expect(catalogSearch).toHaveAttribute('href', '/market-data/indices?q=SOX');
		expect(await catalogSearch.evaluate((link) => link.closest('form'))).toBeNull();
		const originalViewport = page.viewportSize() ?? { width: 1280, height: 800 };
		try {
			for (const width of [360, 980, 1280]) {
				await page.setViewportSize({ width, height: originalViewport.height });
				await expect(persistentIndexLink).toBeVisible();
				expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
					width
				);
				const importPanel = page.locator('section.panel[aria-labelledby="import-prices"]');
				const catalogPanel = page.locator('section.panel[aria-labelledby="imported-symbols"]');
				const importBounds = await importPanel.boundingBox();
				const catalogBounds = await catalogPanel.boundingBox();
				const mainBounds = await page.locator('main.workspace-content').boundingBox();
				expect(importBounds).not.toBeNull();
				expect(catalogBounds).not.toBeNull();
				expect(mainBounds).not.toBeNull();
				if (!importBounds || !catalogBounds || !mainBounds)
					throw new Error('Market data panels are missing from the responsive layout');
				for (const box of [importBounds, catalogBounds]) {
					expect(box.x).toBeGreaterThanOrEqual(mainBounds.x - 1);
					expect(box.x + box.width).toBeLessThanOrEqual(mainBounds.x + mainBounds.width + 1);
				}
				const controls = await catalogPanel
					.locator(
						'form.catalog-search select, form.catalog-search input, form.catalog-search button'
					)
					.evaluateAll((elements) =>
						elements.map((element) => {
							const box = element.getBoundingClientRect();
							return { left: box.left, right: box.right };
						})
					);
				expect(controls.length).toBeGreaterThan(0);
				for (const control of controls) {
					expect(control.left).toBeGreaterThanOrEqual(catalogBounds.x - 1);
					expect(control.right).toBeLessThanOrEqual(catalogBounds.x + catalogBounds.width + 1);
				}
				if (width < 1080) {
					expect(importBounds.y + importBounds.height).toBeLessThanOrEqual(catalogBounds.y + 1);
				} else {
					expect(importBounds.x + importBounds.width).toBeLessThanOrEqual(catalogBounds.x + 1);
					expect(catalogBounds.width).toBeGreaterThan(importBounds.width);
				}
			}
		} finally {
			await page.setViewportSize(originalViewport);
		}
		await catalogSearch.click();
		await expect(page).toHaveURL(origin + '/market-data/indices?q=SOX');
		const catalogRow = page.getByRole('row').filter({ hasText: 'SOX.INDX' });
		await expect(catalogRow).toContainText('EODHD');
		await expect(catalogRow).toContainText(lastSession);
		await expect(catalogRow).toContainText('5,200');
		const chartLink = catalogRow.getByRole('link', {
			name: 'SOX.INDX PHLX Semiconductor のチャートを表示'
		});
		await expect(chartLink).toHaveAttribute('href', archiveIndexPath);
		await chartLink.click();
		await expect(page).toHaveURL(origin + archiveIndexPath);
		await expect(page.getByRole('heading', { name: 'SOX.INDX' })).toBeVisible();
		await expect(
			page.getByRole('img', { name: '日足価格チャート' }).locator('canvas').first()
		).toBeVisible();
		let chartSession = page.getByRole('slider');
		await expect(chartSession).toHaveAttribute(
			'aria-valuetext',
			`${lastSession}, 終値 5,200 指数ポイント`
		);
		await page.getByRole('button', { name: '週足' }).click();
		await expect(page.getByRole('img', { name: '週足価格チャート' })).toBeVisible();
		await expect(chartSession).toHaveAttribute(
			'aria-valuetext',
			`${lastSession}, 終値 5,200 指数ポイント`
		);
		await page.getByRole('button', { name: '月足' }).click();
		await expect(page.getByRole('img', { name: '月足価格チャート' })).toBeVisible();
		await expect(chartSession).toHaveAttribute(
			'aria-valuetext',
			`${lastSession}, 終値 5,200 指数ポイント`
		);
		await page.goto(origin + datedIndexChart);
		await expect(page).toHaveURL(origin + datedIndexChart);
		await expect(page.getByRole('slider')).toHaveAttribute(
			'aria-valuetext',
			`${firstSession}, 終値 5,190 指数ポイント`
		);

		await page.goto(origin + '/market-data/indices?q=VIX');
		const vixRow = page.getByRole('row').filter({ hasText: 'VIX.INDX' });
		await expect(vixRow).toContainText(lastSession);
		await expect(vixRow).toContainText('5,200');
		const vixChartLink = vixRow.getByRole('link', {
			name: 'VIX.INDX Cboe Volatility Index のチャートを表示'
		});
		await expect(vixChartLink).toHaveAttribute('href', archiveVixPath);
		await vixChartLink.click();
		await expect(page).toHaveURL(origin + archiveVixPath);
		await expect(page.getByRole('heading', { name: /VIX\.INDX/ })).toBeVisible();
		await expect(
			page.getByRole('img', { name: '日足価格チャート' }).locator('canvas').first()
		).toBeVisible();
		chartSession = page.getByRole('slider');
		await expect(chartSession).toHaveAttribute(
			'aria-valuetext',
			`${lastSession}, 終値 5,200 指数ポイント`
		);
		await expect(chartSession).toHaveAttribute('max', '5');
		await page.getByRole('heading', { level: 1, name: 'VIX.INDX' }).hover();
		await chartSession.focus();
		await chartSession.press('Home');
		await expect(chartSession).toHaveAttribute(
			'aria-valuetext',
			'2025-08-20, 終値 4,000 指数ポイント'
		);
		const anonymous = await request.newContext();
		try {
			const denied = await anonymous.get(origin + archiveVixPath + '/history', {
				maxRedirects: 0
			});
			expect(denied.status()).toBe(303);
		} finally {
			await anonymous.dispose();
		}

		await page.goto(origin + '/discover?market=US&q=SOX');
		const indexSearch = page.getByRole('link', { name: '「SOX」を保存済み指数から検索' });
		await expect(indexSearch).toHaveAttribute('href', '/market-data/indices?q=SOX');
		await indexSearch.click();
		await expect(page).toHaveURL(origin + '/market-data/indices?q=SOX');
		const row = page.getByRole('row').filter({ hasText: 'SOX.INDX' });
		await expect(row).toContainText('EODHD');
		await expect(row).toContainText(lastSession);
		await expect(row).toContainText('5,200');
	});

	await test.step('the owner can save an installation-wide provider call budget', async () => {
		const budgetPath = origin + '/market-data/budget';
		const saved = await page.request.post(budgetPath, {
			headers: { origin, accept: 'text/html' },
			form: { provider: 'eodhd', daily: '12', monthly: '90' }
		});
		expect(saved.status()).toBe(200);
		expect(await saved.text()).toContain('EODHD の上限を保存しました。');
		await page.goto(origin + '/market-data');
		await page.getByLabel('市場とプロバイダー').selectOption('eodhd');
		await expect(page.getByText(/本日12件 · 今月90件/)).toBeVisible();
	});

	await test.step('save AI limits after passkey freshness expires and keep the model picker usable', async () => {
		if (!state) throw new Error('Browser fixture storage is unavailable');
		// Keep the authenticated cookie valid but age its session so this covers the automatic
		// passkey reauthentication path used by protected AI settings mutations.
		const sessionCookie = (await page.context().cookies(origin)).find(
			(cookie) => cookie.name === 'trendivis-local-session'
		);
		if (!sessionCookie) throw new Error('Owner session cookie is unavailable');
		const sessionHash = createHash('sha256').update(sessionCookie.value).digest('base64url');
		const proxy = await getPlatformProxy<{ DB: D1Database }>({
			configPath: join(state, 'wrangler.json'),
			envFiles: [],
			persist: { path: join(state, 'v3') },
			remoteBindings: false
		});
		try {
			const agedSession = await proxy.env.DB.prepare(
				'UPDATE passkey_sessions SET issued_at = 0 WHERE token_hash = ?'
			)
				.bind(sessionHash)
				.run();
			expect(agedSession.meta.changes).toBe(1);
		} finally {
			await proxy.dispose();
		}

		const modelCatalogMatcher = (url: URL) => url.pathname === '/api/v1/insights/ai-models';
		await page.route(modelCatalogMatcher, async (route) => {
			await route.fulfill({
				status: 200,
				json: {
					items: [
						{
							id: 'openai/gpt-test-long-name',
							displayName:
								'OpenAI GPT Test Model With A Deliberately Long Display Name For Narrow Screens'
						}
					],
					nextOffset: null,
					total: 1
				}
			});
		});

		await chooseResearchPreference(page, '日本語');
		await page.goto(origin + '/ai-settings');
		await expect(page.getByRole('heading', { name: 'AIモデル設定' })).toBeVisible();
		const reauthenticationPrompt = page.getByText(/保存時にパスキーで本人確認します。/);
		await expect(reauthenticationPrompt).toBeVisible();
		const budgetForm = page.locator('form.budget-form');
		await page.getByLabel('日次上限（USD）').fill('2');
		await page.getByLabel('月次上限（USD）').fill('20');
		await page.getByLabel('1分析上限（USD）').fill('0.25');
		await page.getByLabel('日次API呼出上限').fill('10');
		await page.getByLabel('同時実行上限').fill('1');
		expect(
			await budgetForm
				.locator('input:invalid')
				.evaluateAll((inputs: HTMLInputElement[]) =>
					inputs.map(({ name, value, validationMessage }) => ({ name, value, validationMessage }))
				)
		).toEqual([]);
		const authOptions = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				response.url().endsWith('/api/v1/auth/login-options'),
			{ timeout: 8_000 }
		);
		const budgetPost = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname === '/ai-settings',
			{ timeout: 8_000 }
		);
		const passkeyReauthentication = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				response.url().endsWith('/api/v1/auth/login-verify'),
			{ timeout: 8_000 }
		);
		await page.getByRole('button', { name: '予算を保存' }).click();
		const authOptionsResponse = await authOptions;
		expect(authOptionsResponse.status()).toBe(200);
		const authenticationResponse = await passkeyReauthentication;
		expect(authenticationResponse.status()).toBe(200);
		const staleSaveResponse = await budgetPost;
		let staleSaveError = '';
		if (!staleSaveResponse.ok()) {
			const payload = (await staleSaveResponse.json().catch(() => null)) as {
				data?: { error?: unknown };
			} | null;
			staleSaveError = String(payload?.data?.error ?? 'unknown_action_error');
		}
		expect(staleSaveResponse.status(), staleSaveError).toBe(200);
		await expect(page.getByRole('status')).toHaveText('予算上限を保存しました。');
		await expect(page.getByLabel('日次上限（USD）')).toHaveValue('2');
		await expect(page.getByLabel('月次上限（USD）')).toHaveValue('20');
		await expect(page.getByLabel('1分析上限（USD）')).toHaveValue('0.25');
		await expect(page.getByLabel('日次API呼出上限')).toHaveValue('10');
		await expect(page.getByLabel('同時実行上限')).toHaveValue('1');

		// Save again with the now-fresh passkey session to cover both paths with ordinary values.
		await page.getByLabel('日次上限（USD）').fill('1');
		await page.getByLabel('月次上限（USD）').fill('10');
		const freshBudgetSave = page.waitForResponse(
			(response) => response.request().method() === 'POST' && response.url().includes('?/budget')
		);
		await page.getByRole('button', { name: '予算を保存' }).click();
		const freshSaveResponse = await freshBudgetSave;
		const freshSaveBody = await freshSaveResponse.text();
		expect(freshSaveResponse.status(), freshSaveBody).toBe(200);
		await expect(page.getByRole('status')).toHaveText('予算上限を保存しました。');
		await page.reload();
		await expect(page.getByLabel('日次上限（USD）')).toHaveValue('1');
		await expect(page.getByLabel('月次上限（USD）')).toHaveValue('10');
		await expect(page.getByLabel('1分析上限（USD）')).toHaveValue('0.25');
		await expect(page.getByLabel('日次API呼出上限')).toHaveValue('10');
		await expect(page.getByLabel('同時実行上限')).toHaveValue('1');

		await test.step('persist the OpenRouter data-sharing choice', async () => {
			const sharingSection = page.getByRole('region', { name: 'AI分析データの外部送信' });
			await expect(sharingSection.getByText('送信を停止しています', { exact: true })).toBeVisible();
			const allowResponse = page.waitForResponse(
				(response) =>
					response.request().method() === 'POST' && response.url().includes('?/dataSharing')
			);
			await sharingSection.getByRole('button', { name: 'OpenRouterへの送信を許可' }).click();
			expect((await allowResponse).status()).toBe(200);
			await expect(sharingSection.getByText('送信を許可しています', { exact: true })).toBeVisible();
			await expect(page.getByRole('status')).toHaveText(
				'OpenRouterへの分析データ送信を許可しました。'
			);
			await page.reload();
			const persistedSharingSection = page.getByRole('region', { name: 'AI分析データの外部送信' });
			await expect(
				persistedSharingSection.getByText('送信を許可しています', { exact: true })
			).toBeVisible();

			const stopResponse = page.waitForResponse(
				(response) =>
					response.request().method() === 'POST' && response.url().includes('?/dataSharing')
			);
			await persistedSharingSection
				.getByRole('button', { name: 'OpenRouterへの送信を停止' })
				.click();
			expect((await stopResponse).status()).toBe(200);
			await expect(
				persistedSharingSection.getByText('送信を停止しています', { exact: true })
			).toBeVisible();
			await page.reload();
			const stoppedSharingSection = page.getByRole('region', { name: 'AI分析データの外部送信' });
			await expect(
				stoppedSharingSection.getByText('送信を停止しています', { exact: true })
			).toBeVisible();
		});

		const viewports = [
			{ width: 1280, height: 900 },
			{ width: 390, height: 844 },
			{ width: 320, height: 760 }
		];
		for (const viewport of viewports) {
			await page.setViewportSize(viewport);
			const picker = page.locator('.model-picker-trigger').first();
			await picker.scrollIntoViewIfNeeded();
			await picker.click();
			const dialog = page.getByRole('dialog', { name: 'OpenRouterモデルを選択' });
			await expect(dialog).toBeVisible();
			await expect(
				dialog.getByRole('button', { name: /OpenAI GPT Test Model With/ })
			).toBeVisible();
			const box = await dialog.boundingBox();
			if (!box) throw new Error('Model picker dialog has no layout bounds');
			expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(12);
			expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(32);
			await dialog.getByRole('button', { name: /OpenAI GPT Test Model With/ }).click();
			await expect(
				picker.getByText(/OpenAI GPT Test Model With A Deliberately Long/)
			).toBeVisible();
			await expect(picker.getByText('モデルを選ぶ', { exact: true })).toBeVisible();
			const pickerBox = await picker.boundingBox();
			const actionBox = await picker.getByText('モデルを選ぶ', { exact: true }).boundingBox();
			if (!pickerBox || !actionBox) throw new Error('Model picker trigger has no layout bounds');
			expect(actionBox.x).toBeGreaterThanOrEqual(pickerBox.x);
			expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(pickerBox.x + pickerBox.width + 1);
		}
		await page.unroute(modelCatalogMatcher);
	});

	await test.step('freeze a verified historical replay input and download it', async () => {
		if (!state) throw new Error('Browser fixture storage is unavailable');
		const proxy = await getPlatformProxy<{ DB: D1Database; HISTORY: R2Bucket }>({
			configPath: join(state, 'wrangler.json'),
			envFiles: [],
			persist: { path: join(state, 'v3') },
			remoteBindings: false
		});
		try {
			await seedVerifiedReplay(proxy.env);
		} finally {
			await proxy.dispose();
		}
		await chooseResearchPreference(page, 'English');
		const query = new URLSearchParams({
			session: historicalInputSession,
			asOf: historicalInputSession + 'T17:18'
		});
		await page.goto(origin + historicalRosterPath + '?' + query);
		await page.getByRole('link', { name: 'Prepare historical input', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Historical replay inputs' })).toBeVisible();
		await expect(page.getByLabel('Trading date', { exact: true })).toHaveValue(
			historicalInputSession
		);
		await page.getByLabel('J-Quants codes').fill(`${historicalInputSymbol}, 86020`);
		const freeze = page.getByRole('button', { name: 'Freeze selection', exact: true });
		await freeze.click();
		await expect(page.getByRole('alert')).toHaveText(
			'No complete capture was verified for this date by the requested cutoff.'
		);
		const confirmedCutoff = historicalInputSession + 'T18:00';
		await page.goto(
			origin +
				historicalInputPath +
				'?' +
				new URLSearchParams({ session: historicalInputSession, asOf: confirmedCutoff })
		);
		await expect(page.getByLabel('Decision cutoff (JST)', { exact: true })).toHaveValue(
			/18:00(?::00)?$/
		);
		const retry = await page.request.post(origin + historicalInputPath + '?/create', {
			headers: { origin, accept: 'text/html' },
			form: {
				session: historicalInputSession,
				asOf: confirmedCutoff,
				codes: `${historicalInputSymbol}, 86020`
			},
			maxRedirects: 0,
			timeout: 15_000
		});
		expect(retry.status(), 'The later cutoff should freeze the witnessed capture').toBe(303);
		const frameUrl = new URL(retry.headers().location ?? '', origin);
		expect(frameUrl.pathname).toBe(historicalInputPath);
		expect(frameUrl.searchParams.get('frame')).toMatch(/^[a-f0-9]{64}$/);
		await page.goto(frameUrl.href);
		const saved = page.url();
		const id = new URL(saved).searchParams.get('frame');
		const frame = page.getByRole('region', { name: 'Saved decision frame' });
		await expect(frame.getByRole('row', { name: /86020/ })).toContainText('No indexed price');
		const download = frame.getByRole('link', { name: 'Download worker input' });
		await expect(download).toHaveCount(0);
		const blocked = await page.request.post(
			origin + historicalInputPath + `?/advance&frame=${id}`,
			{
				headers: { origin: 'https://untrusted.invalid' },
				form: { frame: id ?? '' },
				maxRedirects: 0
			}
		);
		expect(blocked.status()).toBe(403);
		const advance = frame.getByRole('button', { name: 'Continue preparation', exact: true });
		await advance.click();
		await expect(frame.getByText('2/3', { exact: true })).toBeVisible();
		await advance.click();
		await expect(download).toBeVisible();
		const downloadUrl = new URL((await download.getAttribute('href')) ?? '', origin).href;
		const inputResponse = await page.request.get(downloadUrl);
		expect(inputResponse.status()).toBe(200);
		expect(inputResponse.headers()['cache-control']).toContain('no-store');
		expect(inputResponse.headers()['content-disposition']).toContain('attachment');
		const input = await inputResponse.json();
		expect(input.as_of).toBe(historicalInputSession + 'T09:00:00.000Z');
		expect(input.calendar).toHaveLength(301);
		expect(input.benchmark_bars).toHaveLength(301);
		expect(input.instruments).toHaveLength(1);
		expect(input.instruments[0].id).toBe('jquants:' + historicalInputSymbol);
		expect(input.instruments[0].bars).toHaveLength(301);
		await page.goto(saved);
		await expect(download).toBeVisible();
		expect(await (await page.request.get(downloadUrl)).json()).toEqual(input);
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: '履歴再生の入力' })).toBeVisible();
		await expect(page.getByRole('row', { name: /86020/ })).toContainText(
			'指定日の索引済み価格なし'
		);
		await expect(page.getByRole('link', { name: 'ワーカー入力をダウンロード' })).toBeVisible();
	});

	await test.step('verify a witnessed holdout from the saved owner comparison', async () => {
		if (!state) throw new Error('Browser fixture storage is unavailable');
		const proxy = await getPlatformProxy<{ DB: D1Database; HISTORY: R2Bucket }>({
			configPath: join(state, 'wrangler.json'),
			envFiles: [],
			persist: { path: join(state, 'v3') },
			remoteBindings: false
		});
		try {
			await seedHoldout(proxy.env);
		} finally {
			await proxy.dispose();
		}
		await chooseResearchPreference(page, 'English');
		await page.goto(await createCohortReport('2026-05-07'));
		const parent = new URL(page.url()).searchParams.get('report');
		const parentUrl = page.url();
		const holdoutAction = `${origin}${comparisonPath}?/holdout&report=${parent}`;
		const foreign = await page.request.post(holdoutAction, {
			headers: { origin: 'https://untrusted.invalid' },
			form: { validationFrom: '2026-05-13', testFrom: '2026-05-19', embargoSessions: '1' },
			maxRedirects: 0
		});
		expect(foreign.status()).toBe(403);
		const controls = page.getByRole('region', { name: 'Chronological holdout', exact: true });
		const validation = controls.getByLabel('Validation start', { exact: true });
		const testing = controls.getByLabel('Test start', { exact: true });
		const save = controls.getByRole('button', { name: 'Run holdout', exact: true });
		await validation.fill('2026-05-13');
		await testing.fill('2026-05-16');
		await controls.getByLabel('Gap (trading sessions)', { exact: true }).fill('1');
		await save.click();
		await expect(controls.getByRole('alert')).toBeVisible();
		await expect(testing).toHaveValue('2026-05-16');
		const savedHoldout = await page.request.post(holdoutAction, {
			headers: { origin, accept: 'text/html' },
			form: { validationFrom: '2026-05-13', testFrom: '2026-05-19', embargoSessions: '1' },
			maxRedirects: 0,
			timeout: 15_000
		});
		expect(savedHoldout.status()).toBe(303);
		const holdoutUrl = new URL(savedHoldout.headers().location ?? '', origin);
		expect(holdoutUrl.pathname).toBe(comparisonPath);
		expect(holdoutUrl.searchParams.get('report')).toBe(parent);
		expect(holdoutUrl.searchParams.get('holdout')).toMatch(/^[a-f0-9]{64}$/);
		await page.goto(holdoutUrl.href);
		const pinned = page.url();
		const region = page.getByRole('region', { name: 'Chronological holdout results', exact: true });
		await expect(region.getByText('Source events', { exact: true }).locator('..')).toHaveText(
			/Source events\s*6/
		);
		await expect(region.getByText('Verified decisions', { exact: true }).locator('..')).toHaveText(
			/Verified decisions\s*4/
		);
		await expect(
			region.getByText('Unverified publication', { exact: true }).locator('..')
		).toHaveText(/Unverified publication\s*1/);
		await expect(region.getByText('Unverified entry', { exact: true }).locator('..')).toHaveText(
			/Unverified entry\s*1/
		);
		const raw = (fold: string, sessions: number) =>
			region
				.getByRole('table', { name: fold, exact: true })
				.getByRole('row', { name: new RegExp(`^${sessions} trading sessions? All triggers`) });
		await expect(
			raw('Training', 1).getByRole('cell', { name: '+1.9%', exact: true })
		).toBeVisible();
		expect((await raw('Training', 5).getByRole('cell').allTextContents()).slice(0, 4)).toEqual([
			'1',
			'1',
			'0',
			'0'
		]);
		expect((await raw('Validation', 1).getByRole('cell').allTextContents()).slice(0, 5)).toEqual([
			'1',
			'0',
			'1',
			'0',
			'1'
		]);
		await expect(raw('Test', 1).getByRole('cell', { name: '+1.9%', exact: true })).toBeVisible();
		const reload = await page.reload();
		expect(reload?.headers()['cache-control']).toContain('no-store');
		await expect(page).toHaveURL(pinned);
		await page.goto(parentUrl);
		await page
			.getByRole('region', { name: 'Saved holdout runs', exact: true })
			.getByRole('link', { name: 'Open report', exact: true })
			.first()
			.click();
		await expect(page).toHaveURL(pinned);
		await chooseResearchPreference(page, '日本語');
		await expect(page.getByRole('heading', { name: '時系列ホールドアウトの結果' })).toBeVisible();
		const viewport = page.viewportSize();
		if (viewport) {
			await page.setViewportSize({ width: 390, height: 844 });
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
			await page.setViewportSize(viewport);
		}
	});

	await test.step('save and evaluate a fixed walk-forward plan with separate terminal results', async () => {
		await chooseResearchPreference(page, 'English');
		await page.goto(await createCohortReport('2025-07-01'));
		const parent = new URL(page.url()).searchParams.get('report');
		const region = page.getByRole('region', { name: 'Walk-forward evaluation', exact: true });
		const save = region.getByRole('button', { name: 'Save walk-forward plan', exact: true });
		const evaluate = region.getByRole('button', { name: 'Evaluate saved plan', exact: true });
		await expect(evaluate).toHaveCount(0);
		const foreign = await page.request.post(
			`${origin}${comparisonPath}?/createWalkForward&report=${parent}`,
			{ headers: { origin: 'https://untrusted.invalid' }, form: {}, maxRedirects: 0 }
		);
		expect(foreign.status()).toBe(403);
		await save.click();
		await expect(page).toHaveURL(
			(url) =>
				url.searchParams.get('report') === parent &&
				/^[a-f0-9]{64}$/.test(url.searchParams.get('walkForward') ?? '')
		);
		const savedPlan = page.url();
		await expect(evaluate).toBeVisible();
		await expect(region.getByRole('heading', { name: 'Validation aggregate' })).toHaveCount(0);
		await evaluate.click();
		await expect(
			region.getByRole('heading', { name: 'Validation aggregate', exact: true })
		).toBeVisible();
		await expect(region.getByRole('heading', { name: 'Terminal test', exact: true })).toBeVisible();
		await expect(evaluate).toHaveCount(0);
		await expect(page).toHaveURL(savedPlan);
		const reloaded = await page.reload();
		expect(reloaded?.headers()['cache-control']).toContain('no-store');
		await expect(region.getByRole('heading', { name: 'Terminal test', exact: true })).toBeVisible();
		if ((await page.locator('html').getAttribute('data-theme')) === 'dark') {
			await chooseResearchPreference(page, 'Light theme');
		}
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
		await expect(region.getByRole('heading', { name: 'Validation aggregate' })).toBeVisible();
		await chooseResearchPreference(page, 'Dark theme');
		await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
		await chooseResearchPreference(page, '日本語');
		await expect(
			page
				.getByRole('region', { name: 'ウォークフォワード評価', exact: true })
				.getByRole('heading', { name: '検証期間の集計', exact: true })
		).toBeVisible();
		const viewport = page.viewportSize();
		if (viewport) {
			await page.setViewportSize({ width: 390, height: 844 });
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
			await page.setViewportSize(viewport);
		}
	});

	await test.step('dry-run and resume deletion of a synthetic private analysis job', async () => {
		if (!state) throw new Error('Browser fixture storage is unavailable');
		const proxy = await getPlatformProxy<{ DB: D1Database; HISTORY: R2Bucket }>({
			configPath: join(state, 'wrangler.json'),
			envFiles: [],
			persist: { path: join(state, 'v3') },
			remoteBindings: false
		});
		try {
			const { DB, HISTORY } = proxy.env;
			const runKey = createHash('sha256').update('synthetic owner retention').digest('hex');
			const runTime = '2026-08-20T08:00:00.000Z';
			await DB.prepare(
				`INSERT INTO analysis_runs (run_key,market,session_date,input_manifest_hash,input_cutoff_at,
					feature_version,strategy_version,eligible_ids_json,eligible_count,status,attempts,
					created_at,finished_at,source,scope)
				VALUES (?1,'JP',?2,'retention-fixture',?3,'fixture','fixture','[]',0,'failed',1,?3,?3,
					'private','watchlist')`
			)
				.bind(runKey, lastSession, runTime)
				.run();
			const settled = await writeArtifact(HISTORY, `private/watchlist/chunks/${runKey}/0`, {
				sample: 1
			});
			const delayed = await writeArtifact(HISTORY, `private/watchlist/ranked-parts/${runKey}/0`, {
				sample: 2
			});
			const shared = await writeArtifact(HISTORY, 'private/watchlist/raw', { sample: 3 });
			await DB.batch([
				DB.prepare(
					`INSERT INTO private_analysis_artifact_intents (run_key,artifact_key,write_id,settled_at)
					VALUES (?1,?2,'browser-acknowledged',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
				).bind(runKey, settled.key),
				DB.prepare(
					`INSERT INTO private_analysis_artifact_intents (run_key,artifact_key,write_id)
					VALUES (?1,?2,'browser-in-flight')`
				).bind(runKey, delayed.key)
			]);

			await chooseResearchPreference(page, 'English');
			const journal = '/market-data/watchlist/analysis/runs';
			const detail = origin + journal + '?run=' + runKey;
			const loaded = await page.goto(detail);
			expect(loaded?.headers()['cache-control']).toContain('no-store');
			const panel = page.getByRole('region', { name: 'Run retention', exact: true });
			const confirmation = panel.getByLabel('Deletion confirmation', { exact: true });
			const previewHash = await panel.locator('input[name=previewHash]').inputValue();
			expect(previewHash).toMatch(/^[a-f0-9]{64}$/);
			await expect(confirmation).toBeVisible();
			expect(await HISTORY.head(settled.key)).not.toBeNull();
			const action = origin + journal + '?/purge&run=' + runKey;
			const form = { previewHash, confirmation: 'PURGE ' + runKey };
			const otherOrigin = await page.request.post(action, {
				headers: { origin: 'https://untrusted.invalid' },
				form,
				maxRedirects: 0
			});
			expect(otherOrigin.status()).toBe(403);
			const foreign = await page.request.get(
				origin + '/market-data/jquants:99990/analysis?run=' + runKey
			);
			expect(foreign.status()).toBe(404);

			const sessions = await DB.prepare('SELECT token_hash, issued_at FROM passkey_sessions').all<{
				token_hash: string;
				issued_at: number;
			}>();
			await DB.prepare('UPDATE passkey_sessions SET issued_at = issued_at - 360000').run();
			try {
				const stale = await page.request.post(action, {
					headers: { origin, accept: 'text/html' },
					form,
					maxRedirects: 0
				});
				expect(stale.status()).toBe(401);
				expect(
					await DB.prepare('SELECT run_key FROM analysis_runs WHERE run_key = ?')
						.bind(runKey)
						.first()
				).not.toBeNull();
			} finally {
				await DB.batch(
					sessions.results.map(({ token_hash, issued_at }) =>
						DB.prepare('UPDATE passkey_sessions SET issued_at = ? WHERE token_hash = ?').bind(
							issued_at,
							token_hash
						)
					)
				);
			}

			await confirmation.fill(form.confirmation);
			await panel.getByRole('button', { name: 'Permanently delete run', exact: true }).click();
			await expect(panel.getByText('Run metadata deleted. Cleanup is pending.')).toBeVisible();
			expect(await HISTORY.head(settled.key)).not.toBeNull();
			await page.goto(detail);
			await panel.getByRole('button', { name: 'Continue cleanup', exact: true }).click();
			await expect(panel.getByText('Run cleanup complete.')).toBeVisible();
			expect(await HISTORY.head(settled.key)).toBeNull();
			expect((await HISTORY.head(delayed.key))?.size).toBe(0);
			expect(await HISTORY.head(shared.key)).not.toBeNull();
		} finally {
			await proxy.dispose();
		}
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

	await test.step('keep the private brief compact while editions are being prepared', async () => {
		if (!state) throw new Error('Missing local Worker fixture');
		await stopWorker();
		await startWorker(state, true);
		for (const width of [360, 1440]) {
			await page.setViewportSize({ width, height: 800 });
			await page.goto(origin + '/today?market=ALL');
			await expect(page.getByRole('heading', { name: '今日のマーケット' })).toBeVisible();
			await expect(
				page.locator('.panel').filter({ hasText: '市場の朝刊を準備しています。' })
			).toBeVisible();
			const marketDetails = page.getByRole('region', { name: '市場の詳しい内訳・取得状況' });
			await expect(
				marketDetails.getByRole('heading', { name: '日本市場', exact: true })
			).toBeVisible();
			await expect(
				marketDetails.getByRole('heading', { name: '米国市場', exact: true })
			).toBeVisible();
			await expect(marketDetails.getByRole('region', { name: '運用情報・収集状況' })).toBeVisible();
			await expect(page.getByRole('heading', { name: 'この動きの読み方' })).toHaveCount(0);
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
				width
			);
			await page.screenshot({ path: test.info().outputPath(`today-private-renewal-${width}.png`) });
		}
	});
});
