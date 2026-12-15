import { MarketBudget, marketBudgetLimits, type MarketBudgetPolicy } from './market-budget.ts';
import type { ExchangeCalendarYears } from '@trendivis/providers';
import { MarketCaptureWitnesses } from './market-capture-witnesses.ts';
import { MarketDailyScanStore, type MarketDailyScanMode } from './market-daily-scans.ts';
import { JQuantsBackfillStore } from './market-jquants-backfill-store.ts';
import { scheduledScanDate } from './market-scan-schedule.ts';
import { advanceMarketScanStep, type MarketScanStepEnv } from './market-scan-step.ts';

const jp = { provider: 'jquants', exchange: 'JP' } as const;
const priorityWait = 60_000;
const progressWait = 1_000;
export const jquantsBackfillCron = '*/5 * * * *';
const maxDelaySeconds = 43_200;

export interface JQuantsBackfillMessage {
	runId: string;
}

interface BackfillEnv extends MarketScanStepEnv {
	JQUANTS_BACKFILL?: Queue<JQuantsBackfillMessage>;
	calendarYears?: ExchangeCalendarYears;
}

export function marketBackfillMode(value: string | undefined): MarketDailyScanMode | null {
	return value === 'fixture' || value === 'live' ? value : null;
}

export async function scheduleJQuantsBackfill(env: BackfillEnv, now: number) {
	const mode = marketBackfillMode(env.MARKET_BACKFILL_MODE);
	if (!mode || !env.JQUANTS_BACKFILL) return;
	const run = await new JQuantsBackfillStore(env.DB).current(mode);
	if (run?.status === 'running' && run.availableAt <= now && (run.leaseExpiresAt ?? 0) <= now) {
		await env.JQUANTS_BACKFILL.send({ runId: run.runId });
	}
}

export function protectDailyBudget(policy: MarketBudgetPolicy): MarketBudgetPolicy {
	return {
		daily: Math.min(10, Math.ceil(policy.daily / 4)),
		monthly: Math.min(100, Math.ceil(policy.monthly / 4))
	};
}

export async function advanceJQuantsBackfill(
	runId: string,
	env: BackfillEnv,
	prioritizeDaily: boolean,
	now = Date.now()
) {
	const mode = marketBackfillMode(env.MARKET_BACKFILL_MODE);
	const queue = env.JQUANTS_BACKFILL;
	if (!mode || !queue) return;
	const plans = new JQuantsBackfillStore(env.DB);
	if ((await plans.get(runId))?.mode !== mode) return;
	const lease = await plans.claim(runId);
	if (!lease) return;
	const scans = new MarketDailyScanStore(env.DB);
	const next = async (
		availableAt?: number,
		reason?: 'budget' | 'daily_priority' | 'scan_pending'
	) => {
		const run = await plans.settle(lease, { availableAt, reason });
		if (run?.status !== 'running') return;
		const delaySeconds = Math.max(1, Math.ceil((run.availableAt - Date.now()) / 1_000));
		// Long pauses survive in D1 and are redispatched by Cron.
		if (delaySeconds <= maxDelaySeconds) await queue.send({ runId }, { delaySeconds });
	};
	if (prioritizeDaily) {
		const sessionDate = scheduledScanDate('JP', now, env.calendarYears);
		const daily = sessionDate && (await scans.findSession({ ...jp, sessionDate }, mode));
		if (!daily || ['queued', 'active', 'retry'].includes(daily.status)) {
			return next(now + priorityWait, 'daily_priority');
		}
		if (daily.status !== 'complete') {
			const steps = await scans.listSymbols(daily.id);
			if (
				steps.some(
					({ errorCode }) => errorCode === 'authentication' || errorCode === 'not_configured'
				)
			) {
				await plans.pause(runId, { leaseToken: lease.leaseToken });
				return;
			}
		}
	}
	const linked = await plans.ensureScan(lease);
	if (!linked) return;
	const { job, backfillOwned } = linked;
	if (mode === 'live' && job.status === 'complete') {
		await new MarketCaptureWitnesses(env.DB).attestScan(job.id);
	}
	if (!backfillOwned || ['complete', 'partial', 'failed'].includes(job.status)) {
		return next(Math.max(now + priorityWait, job.availableAt), 'scan_pending');
	}

	let headroom: MarketBudgetPolicy | undefined;
	if (mode === 'live') {
		const limits = marketBudgetLimits(env);
		const policy = await new MarketBudget(env.DB, limits).policy('jquants');
		if (!policy || !env.HISTORY || !env.MARKET_DATA_VAULT_KEY) {
			await plans.pause(runId, { leaseToken: lease.leaseToken });
			return;
		}
		headroom = prioritizeDaily ? protectDailyBudget(policy) : undefined;
		const budget = new MarketBudget(env.DB, limits, {
			requirePolicy: true,
			jquantsHeadroom: headroom
		});
		const { day, month } = await budget.status('jquants');
		if (day.remaining < 1 || month.remaining < 1) {
			return next(
				Math.max(
					now + progressWait,
					day.remaining < 1 ? Date.parse(day.resetsAt) : 0,
					month.remaining < 1 ? Date.parse(month.resetsAt) : 0
				),
				'budget'
			);
		}
	}
	if (!(await plans.isLeaseActive(lease))) return;
	const scanLease = await scans.claim(job.id, mode);
	if (!scanLease) return next(Math.max(now + progressWait, job.availableAt), 'scan_pending');
	if (!(await plans.isLeaseActive(lease))) {
		await scans.release(job.id, scanLease.leaseToken);
		return;
	}
	const outcome = await advanceMarketScanStep(scans, scanLease, env, headroom);
	const current = outcome.job;
	if (current?.status === 'complete' && mode === 'live') {
		await new MarketCaptureWitnesses(env.DB).attestScan(job.id);
	}
	if (current?.status === 'active') await scans.release(job.id, scanLease.leaseToken);
	if (current?.status === 'failed' || current?.status === 'partial') {
		const symbols = await scans.listSymbols(job.id);
		if (
			symbols.some(
				({ errorCode }) => errorCode === 'authentication' || errorCode === 'not_configured'
			)
		) {
			await plans.pause(runId, { leaseToken: lease.leaseToken });
			return;
		}
	}
	return next(
		Math.max(now + progressWait, current?.status === 'retry' ? current.availableAt : 0),
		outcome.reason ?? 'scan_pending'
	);
}
