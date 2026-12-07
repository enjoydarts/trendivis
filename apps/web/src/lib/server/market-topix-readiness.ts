import type { Instrument } from '@trendivis/contracts';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import {
	observationOpens,
	prepareMarketAnalysisInput,
	requiredSessions
} from './market-analysis-input.ts';
import { MarketImportStore } from './market-import-store.ts';
import { scheduledScanDate } from './market-scan-schedule.ts';

export const topixId = 'jquants:TOPIX';
const topixMarket = { market: 'JP', asset: 'index' } as const;

export function isNativeTopix(instrument: Instrument) {
	return (
		instrument.id === topixId &&
		instrument.symbol === 'TOPIX' &&
		instrument.market === topixMarket.market &&
		instrument.asset === topixMarket.asset &&
		instrument.provider === 'jquants' &&
		instrument.currency === 'JPY'
	);
}

export function topixSchedule(now: number) {
	const anchor = scheduledScanDate('JP', now);
	if (!anchor) return null;
	const sessions = exchangeSessions('JP', exchangeCalendarCoverage('JP').from, anchor)?.slice(
		-requiredSessions
	);
	if (!sessions || sessions.length !== requiredSessions) return null;
	return {
		anchor,
		dates: sessions.map(({ date }) => date),
		windows: sessions.map((session) => ({
			session: session.date,
			notBefore: observationOpens(topixMarket, session)
		}))
	};
}

type TopixSchedule = NonNullable<ReturnType<typeof topixSchedule>>;

export async function observedTopixDates(db: D1Database, schedule: TopixSchedule, asOf: string) {
	const { results } = await db
		.prepare(
			`
		SELECT DISTINCT o.session FROM json_each(?1) dates
		JOIN market_bar_observations o ON o.instrument_id = ?2 AND o.session = json_extract(dates.value, '$.session')
		JOIN market_import_jobs j ON j.job_order = o.job_order
		JOIN market_bar_revisions r ON r.instrument_id = o.instrument_id AND r.session = o.session AND r.revision = o.revision
		JOIN market_import_jobs artifact ON artifact.id = r.import_id
		WHERE o.available_at >= json_extract(dates.value, '$.notBefore')
			AND max(o.available_at, j.observed_at) <= ?3 AND artifact.artifact_key IS NOT NULL
			AND json_extract(j.instrument_json, '$.provider') = 'jquants' AND json_extract(j.instrument_json, '$.market') = 'JP'
			AND json_extract(j.instrument_json, '$.asset') = 'index' AND json_extract(j.instrument_json, '$.symbol') = 'TOPIX'
	`
		)
		.bind(JSON.stringify(schedule.windows), topixId, asOf)
		.all<{ session: string }>();
	return new Set(results.map(({ session }) => session));
}

interface TopixPlanWindow {
	from: string;
	to: string;
	sessionDates: string[];
	verifyOnly?: true;
}

export function topixWindows(
	dates: readonly string[],
	saved: ReadonlySet<string>
): TopixPlanWindow[] {
	const months = new Map<string, string[]>();
	for (const date of dates) {
		const month = date.slice(0, 7);
		const group = months.get(month);
		if (group) group.push(date);
		else months.set(month, [date]);
	}
	return [...months.values()].map((days) => {
		const missing = days.filter((date) => !saved.has(date));
		const expected = missing.length ? missing : days;
		return {
			from: expected[0],
			to: expected[expected.length - 1],
			sessionDates: expected,
			...(missing.length ? {} : { verifyOnly: true as const })
		};
	});
}

export async function getTopixReadiness(db: D1Database, bucket: R2Bucket, now = Date.now()) {
	const schedule = topixSchedule(now);
	const baseline = {
		anchor: schedule?.anchor ?? null,
		from: schedule?.dates[0] ?? null,
		target: requiredSessions,
		saved: 0
	};
	if (!schedule) return { ...baseline, state: 'calendar_unavailable' as const };
	const store = new MarketImportStore(db, bucket);
	const asOf = new Date(now).toISOString();
	try {
		const dates = await observedTopixDates(db, schedule, asOf);
		const state = { ...baseline, saved: dates.size };
		if (dates.size < requiredSessions) return { ...state, state: 'missing_history' as const };
		const instrument = await store.getInstrument(topixId);
		if (!instrument || !isNativeTopix(instrument))
			return { ...state, state: 'storage_unavailable' as const };
		const result = await prepareMarketAnalysisInput(store, instrument, schedule.anchor, asOf);
		if (result.preparation.state === 'history_read_limit') {
			return { ...state, state: 'history_read_limit' as const };
		}
		return {
			...state,
			state:
				result.input &&
				result.instrument &&
				isNativeTopix(result.instrument) &&
				result.preparation.state === 'benchmark_ready' &&
				result.input.benchmark_bars?.length === requiredSessions &&
				result.input.benchmark_bars.every(
					(bar, index) => bar.session === schedule.dates[index] && bar.adjustment_policy === 'raw'
				)
					? ('ready' as const)
					: ('storage_unavailable' as const)
		};
	} catch {
		return { ...baseline, state: 'storage_unavailable' as const };
	}
}
