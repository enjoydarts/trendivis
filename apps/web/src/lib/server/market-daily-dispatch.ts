import type { DailyRecoveryScope, DailyRecoveryTarget } from './market-daily-recovery.ts';

const usMarket = { exchange: 'US', provider: 'eodhd' } as const;
const jpMarket = { exchange: 'JP', provider: 'jquants' } as const;
const markets = [jpMarket, usMarket] as const;
const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const dailyScanQueue = 'trendivis-daily-scans-local';
export const dailyScanDeadLetterQueue = 'trendivis-daily-scans-dlq-local';
export const dailyScanRecoveryCron = '*/10 * * * *';

export function dailyScanConfig(setting?: string) {
	if (setting === 'fixture') return { mode: 'fixture', marketList: markets } as const;
	if (setting === 'live') return { mode: 'live', marketList: markets } as const;
	if (setting === 'eodhd') return { mode: 'live', marketList: [usMarket] } as const;
	if (setting === 'jquants') return { mode: 'live', marketList: [jpMarket] } as const;
	return null;
}

export function dailyRecoveryScope(
	config: NonNullable<ReturnType<typeof dailyScanConfig>>
): DailyRecoveryScope {
	const { mode, marketList } = config;
	return { mode, provider: marketList.length === 1 ? marketList[0].provider : undefined };
}

export function parseDailyRecoveryTarget(body: unknown): DailyRecoveryTarget | null {
	if (!body || typeof body !== 'object' || Array.isArray(body) || !('jobId' in body)) return null;
	if (Object.keys(body).some((key) => key !== 'jobId' && key !== 'generation')) return null;
	const { jobId } = body;
	const generation = 'generation' in body ? body.generation : 0;
	if (
		typeof jobId !== 'string' ||
		!jobIdPattern.test(jobId) ||
		typeof generation !== 'number' ||
		!Number.isSafeInteger(generation) ||
		generation < 0
	)
		return null;
	return { jobId, generation };
}
