import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import { usBenchmarkSymbol } from './insights/us-benchmark.ts';
import {
	jquantsPacingLimit,
	MarketBudget,
	marketBudgetLimits,
	type MarketBudgetConfig,
	type MarketBudgetPolicy
} from './market-budget.ts';
import type { MarketDailyScanLease, MarketDailyScanStore } from './market-daily-scans.ts';
import { runEodhdScanStep } from './market-eodhd-scan.ts';
import { MarketImportStore } from './market-import-store.ts';
import { MarketJQuantsPageStore } from './market-jquants-page-store.ts';
import { runJQuantsScanStep } from './market-jquants-scan.ts';
import { loadMarketVaultKey, MarketVault } from './market-vault.ts';

export interface MarketScanStepEnv extends MarketBudgetConfig {
	DB: D1Database;
	HISTORY?: R2Bucket;
	MARKET_DATA_VAULT_KEY?: string;
	MARKET_BACKFILL_MODE?: string;
	MARKET_TOPIX_MODE?: string;
	INSIGHTS_MODE?: string;
	INSIGHTS_EODHD_MODE?: string;
	calendarYears?: ExchangeCalendarYears;
}

export async function advanceMarketScanStep(
	store: MarketDailyScanStore,
	lease: MarketDailyScanLease,
	env: MarketScanStepEnv,
	jquantsHeadroom?: MarketBudgetPolicy,
	generation = 0
) {
	const { job, leaseToken } = lease;
	const step = await store.next(job.id, leaseToken);
	if (!step) return { job: null };
	if (job.mode === 'fixture') {
		// Synthetic pages exercise checkpoints without fetching or saving market data.
		const cursor = job.provider === 'jquants' && !step.cursor ? 'fixture-page-2' : null;
		return { job: await store.checkpoint(job.id, leaseToken, step, cursor) };
	}
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), {
		requirePolicy: true,
		jquantsHeadroom,
		jquantsRequestsPerMinute: jquantsPacingLimit(env.MARKET_BACKFILL_MODE, env.MARKET_TOPIX_MODE)
	});
	if (!env.HISTORY || !key || !(await budget.policy(job.provider))) {
		return {
			job: await store.fail(job.id, leaseToken, step, 'not_configured', { retryable: false })
		};
	}
	const vault = new MarketVault(env.DB, key);
	const benchmarkClose =
		step.symbol === usBenchmarkSymbol &&
		env.INSIGHTS_MODE === 'private' &&
		env.INSIGHTS_EODHD_MODE === 'bulk'
			? exchangeSessions('US', job.sessionDate, job.sessionDate, env.calendarYears)?.[0]?.closesAt
			: undefined;
	const outcome =
		job.provider === 'jquants'
			? await runJQuantsScanStep(job, step, leaseToken, {
					store: new MarketJQuantsPageStore(env.DB, env.HISTORY),
					vault,
					budget
				})
			: await runEodhdScanStep(job, step, {
					store: new MarketImportStore(env.DB, env.HISTORY),
					generation,
					missingBenchmarkRetryAt: benchmarkClose
						? Date.parse(benchmarkClose) + 18 * 3_600_000
						: undefined,
					vault,
					budget
				});
	if (outcome.status === 'success') {
		return { job: await store.checkpoint(job.id, leaseToken, step, outcome.cursor) };
	}
	if (outcome.status === 'deferred') {
		return {
			job: await store.waitForBudget(job.id, leaseToken, step, outcome.availableAt),
			reason: 'budget' as const
		};
	}
	return {
		job: await store.fail(job.id, leaseToken, step, outcome.errorCode, {
			retryable: outcome.retryable,
			retryAfterMs:
				'retryAfterMs' in outcome && typeof outcome.retryAfterMs === 'number'
					? outcome.retryAfterMs
					: undefined
		})
	};
}
