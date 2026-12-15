import {
	eodhdTicker,
	fetchMarketHistory,
	isProviderSession,
	ProviderError
} from '@trendivis/providers';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
import type { MarketBudget } from './market-budget.ts';
import type {
	MarketDailyScanErrorCode,
	MarketDailyScanJob,
	MarketDailyScanStep
} from './market-daily-scans.ts';
import type { MarketImportStore } from './market-import-store.ts';
import type { MarketVault } from './market-vault.ts';

interface EodhdScanOptions {
	store: Pick<MarketImportStore, 'getImport' | 'save'>;
	vault: Pick<MarketVault, 'read'>;
	budget: MarketRequestBudget & Pick<MarketBudget, 'status'>;
	generation?: number;
	missingBenchmarkRetryAt?: number;
	fetch?: typeof fetch;
	now?: () => Date;
}

type EodhdScanJob = Pick<
	MarketDailyScanJob,
	'id' | 'mode' | 'provider' | 'exchange' | 'sessionDate'
>;

export type EodhdScanResult =
	| { status: 'success'; cursor: null }
	| { status: 'deferred'; availableAt: number }
	| {
			status: 'failure';
			errorCode: MarketDailyScanErrorCode;
			retryable: boolean;
			retryAfterMs?: number;
	  };

const maxCalls = 2;

function failure(errorCode: MarketDailyScanErrorCode, retryable = false): EodhdScanResult {
	return { status: 'failure', errorCode, retryable };
}

function imported(received: number): EodhdScanResult {
	return received ? { status: 'success', cursor: null } : failure('no_data');
}

async function exhaustedBudget(
	budget: EodhdScanOptions['budget'],
	now: Date
): Promise<EodhdScanResult> {
	const { day, month } = await budget.status('eodhd', now);
	if (day.limit < maxCalls || month.limit < maxCalls) return failure('budget_exhausted');
	return {
		status: 'deferred',
		availableAt: Math.max(
			now.getTime() + 1_000,
			day.remaining < maxCalls ? Date.parse(day.resetsAt) : 0,
			month.remaining < maxCalls ? Date.parse(month.resetsAt) : 0
		)
	};
}

export async function runEodhdScanStep(
	job: EodhdScanJob,
	step: MarketDailyScanStep,
	{
		store,
		vault,
		budget,
		generation = 0,
		missingBenchmarkRetryAt,
		fetch: fetchImpl = globalThis.fetch,
		now = () => new Date()
	}: EodhdScanOptions
): Promise<EodhdScanResult> {
	const { sessionDate } = job;
	const { symbol } = step;
	if (
		job.mode !== 'live' ||
		job.provider !== 'eodhd' ||
		job.exchange !== 'US' ||
		!job.id ||
		!Number.isSafeInteger(generation) ||
		generation < 0 ||
		!isProviderSession(sessionDate) ||
		step.cursor !== null ||
		step.pages !== 0
	)
		return failure('invalid_request');
	try {
		if (eodhdTicker(symbol) !== symbol) return failure('invalid_request');
	} catch {
		return failure('invalid_request');
	}

	const originalId = `eodhd-daily:${job.id}:${symbol}`;
	const replayedPriceId = `${originalId}:recovered`;
	const emptyId = generation ? `${originalId}:empty:${generation}` : originalId;
	try {
		const original = await store.getImport(originalId);
		// Empty observations are stable for one generation. A saved price survives future replay.
		const previous =
			!generation || original?.received
				? original
				: ((await store.getImport(replayedPriceId)) ?? (await store.getImport(emptyId)));
		if (previous) {
			if (
				previous.instrument.provider !== 'eodhd' ||
				previous.instrument.market !== 'US' ||
				previous.instrument.symbol !== symbol ||
				previous.from !== sessionDate ||
				previous.to !== sessionDate
			)
				return failure('storage_error');
			return imported(previous.received);
		}
	} catch {
		return failure('storage_error', true);
	}

	let apiKey;
	try {
		apiKey = await vault.read('eodhd');
	} catch {
		return failure('storage_error', true);
	}
	if (!apiKey) return failure('not_configured');

	const request = {
		provider: 'eodhd' as const,
		symbol,
		from: sessionDate,
		to: sessionDate,
		maxCalls
	};
	let history;
	try {
		const result = await runBudgetedMarketRequest(
			budget,
			request,
			fetchImpl,
			(meteredFetch) => fetchMarketHistory(request, apiKey, meteredFetch, now),
			now
		);
		if (result instanceof Response) {
			if (result.status !== 429) return failure('storage_error', true);
			try {
				return await exhaustedBudget(budget, now());
			} catch {
				return failure('storage_error', true);
			}
		}
		history = result;
	} catch (error) {
		if (!(error instanceof ProviderError)) return failure('unexpected');
		const status = error.status ?? 0;
		return failure(
			error.code,
			error.code === 'transport_error' || status === 429 || (status >= 500 && status < 600)
		);
	}

	if (!history.bars.length && missingBenchmarkRetryAt !== undefined) {
		const remaining = missingBenchmarkRetryAt - now().getTime();
		if (remaining > 0)
			return { status: 'failure', errorCode: 'no_data', retryable: true, retryAfterMs: remaining };
	}

	try {
		const id = generation && history.bars.length ? replayedPriceId : emptyId;
		const { received } = await store.save(
			{ ...history, from: request.from, to: request.to, observedAt: now().toISOString() },
			{ id }
		);
		return imported(received);
	} catch {
		return failure('storage_error', true);
	}
}
