import {
	eodhdTicker,
	fetchMarketHistory,
	isProviderSession,
	ProviderError
} from '@trendivis/providers';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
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
	budget: MarketRequestBudget;
	fetch?: typeof fetch;
	now?: () => Date;
}

type EodhdScanJob = Pick<
	MarketDailyScanJob,
	'id' | 'mode' | 'provider' | 'exchange' | 'sessionDate'
>;

export type EodhdScanResult =
	| { status: 'success'; cursor: null }
	| { status: 'failure'; errorCode: MarketDailyScanErrorCode; retryable: boolean };

const maxCalls = 2;

function failure(errorCode: MarketDailyScanErrorCode, retryable = false): EodhdScanResult {
	return { status: 'failure', errorCode, retryable };
}

function imported(received: number): EodhdScanResult {
	return received ? { status: 'success', cursor: null } : failure('no_data');
}

export async function runEodhdScanStep(
	job: EodhdScanJob,
	step: MarketDailyScanStep,
	{
		store,
		vault,
		budget,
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

	const id = `eodhd-daily:${job.id}:${symbol}`;
	try {
		const previous = await store.getImport(id);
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
		return failure('storage_error');
	}

	let apiKey;
	try {
		apiKey = await vault.read('eodhd');
	} catch {
		return failure('storage_error');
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
			return failure(result.status === 429 ? 'budget_exhausted' : 'storage_error');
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

	try {
		const { received } = await store.save(
			{ ...history, from: request.from, to: request.to, observedAt: now().toISOString() },
			{ id }
		);
		return imported(received);
	} catch {
		return failure('storage_error');
	}
}
