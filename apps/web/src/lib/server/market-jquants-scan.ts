import { createJQuantsProvider, isProviderSession, ProviderError } from '@trendivis/providers';
import { runBudgetedMarketRequest, type MarketRequestBudget } from './market-budget-request.ts';
import type { MarketBudget, MarketBudgetStatus } from './market-budget.ts';
import type {
	MarketDailyScanErrorCode,
	MarketDailyScanJob,
	MarketDailyScanStep
} from './market-daily-scans.ts';
import type { MarketJQuantsPageStore } from './market-jquants-page-store.ts';
import type { MarketVault } from './market-vault.ts';

type JQuantsScanBudget = MarketRequestBudget & Pick<MarketBudget, 'status'>;
type JQuantsScanJob = Pick<
	MarketDailyScanJob,
	'id' | 'mode' | 'provider' | 'exchange' | 'sessionDate'
>;

interface JQuantsScanOptions {
	store: Pick<MarketJQuantsPageStore, 'getPage' | 'savePage'>;
	vault: Pick<MarketVault, 'read'>;
	budget: JQuantsScanBudget | null;
	fetch?: typeof fetch;
	now?: () => Date;
}

type JQuantsScanBlocked =
	| { status: 'deferred'; availableAt: number }
	| {
			status: 'failure';
			errorCode: MarketDailyScanErrorCode;
			retryable: boolean;
			retryAfterMs?: number;
	  };

export type JQuantsScanResult = { status: 'success'; cursor: string | null } | JQuantsScanBlocked;

const request = { provider: 'jquants', maxCalls: 1 } as const;

function failure(
	errorCode: MarketDailyScanErrorCode,
	retryable = false,
	retryAfterMs?: number
): JQuantsScanBlocked {
	return {
		status: 'failure',
		errorCode,
		retryable,
		...(retryAfterMs === undefined ? {} : { retryAfterMs })
	};
}

export function retryDelay(header: string | null | undefined, now: Date): number | undefined {
	if (!header) return undefined;
	const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - now.getTime();
	return Number.isSafeInteger(delay) && delay >= 0 && Number.isSafeInteger(now.getTime() + delay)
		? delay
		: undefined;
}

function validUsage(period: MarketBudgetStatus['day'], now: number) {
	return (
		period != null &&
		[period.limit, period.committed, period.reserved, period.remaining].every(
			(value) => Number.isSafeInteger(value) && value >= 0
		) &&
		period.remaining === Math.max(0, period.limit - period.committed - period.reserved) &&
		Date.parse(period.resetsAt) > now
	);
}

async function budgetBlock(
	budget: JQuantsScanBudget,
	now: Date
): Promise<JQuantsScanBlocked | null> {
	try {
		const usage = await budget.status(request.provider, now);
		const ms = now.getTime();
		if (
			usage?.provider !== request.provider ||
			!validUsage(usage.day, ms) ||
			!validUsage(usage.month, ms)
		) {
			return failure('storage_error', true);
		}
		const { day, month } = usage;
		if (day.limit < request.maxCalls || month.limit < request.maxCalls)
			return failure('budget_exhausted');
		if (day.remaining >= request.maxCalls && month.remaining >= request.maxCalls) return null;
		return {
			status: 'deferred',
			availableAt: Math.max(
				ms + 1_000,
				day.remaining < request.maxCalls ? Date.parse(day.resetsAt) : 0,
				month.remaining < request.maxCalls ? Date.parse(month.resetsAt) : 0
			)
		};
	} catch {
		return failure('storage_error', true);
	}
}

export async function runJQuantsScanStep(
	job: JQuantsScanJob,
	step: MarketDailyScanStep,
	leaseToken: string,
	{
		store,
		vault,
		budget,
		fetch: fetchImpl = globalThis.fetch,
		now = () => new Date()
	}: JQuantsScanOptions
): Promise<JQuantsScanResult> {
	const { id: jobId, sessionDate } = job;
	const { symbol, cursor } = step;
	if (
		job.mode !== 'live' ||
		job.provider !== 'jquants' ||
		job.exchange !== 'JP' ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
		!isProviderSession(sessionDate) ||
		!leaseToken ||
		(symbol !== '@master' && symbol !== '@prices') ||
		(cursor !== null && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 4096))
	) {
		return failure('invalid_request');
	}

	const identity = {
		jobId,
		sessionDate,
		phase: symbol === '@master' ? 'master' : 'prices',
		cursor
	} as const;
	try {
		const previous = await store.getPage(identity);
		if (previous) return { status: 'success', cursor: previous.nextCursor };
	} catch {
		return failure('storage_error', true);
	}

	let apiKey;
	try {
		apiKey = await vault.read(request.provider);
	} catch {
		return failure('storage_error', true);
	}
	if (!apiKey) return failure('not_configured');
	if (!budget) return failure('storage_error', true);
	const blocked = await budgetBlock(budget, now());
	if (blocked) return blocked;

	let page;
	try {
		const result = await runBudgetedMarketRequest(
			budget,
			request,
			fetchImpl,
			async (meteredFetch) => {
				const provider = createJQuantsProvider({
					apiKey,
					fetch: meteredFetch,
					maxCalls: request.maxCalls,
					now
				});
				if (identity.phase === 'master') {
					const fetched = await provider.datedMasterPage(sessionDate, cursor ?? undefined);
					return {
						phase: 'master' as const,
						items: fetched.items,
						nextCursor: fetched.cursor ?? null,
						observedAt: now().toISOString()
					};
				}
				const fetched = await provider.dailyPricePage(sessionDate, cursor ?? undefined);
				return {
					phase: 'prices' as const,
					items: fetched.items,
					skipped: fetched.skipped,
					nextCursor: fetched.cursor ?? null,
					observedAt: fetched.items[0]?.bar.availableAt ?? now().toISOString()
				};
			},
			now
		);
		if (result instanceof Response) {
			if (result.status !== 429) return failure('storage_error', true);
			const observed = now();
			return (
				(await budgetBlock(budget, observed)) ?? {
					status: 'deferred',
					availableAt:
						observed.getTime() +
						Math.max(1_000, retryDelay(result.headers.get('retry-after'), observed) ?? 0)
				}
			);
		}
		page = result;
	} catch (error) {
		if (!(error instanceof ProviderError)) return failure('unexpected');
		const status = error.status ?? 0;
		const retryable =
			error.code === 'transport_error' || status === 429 || (status >= 500 && status < 600);
		return failure(
			error.code,
			retryable,
			retryable ? retryDelay(error.retryAfter, now()) : undefined
		);
	}

	try {
		const { nextCursor } = await store.savePage({ ...identity, ...page, leaseToken });
		return { status: 'success', cursor: nextCursor };
	} catch {
		return failure('storage_error', true);
	}
}
