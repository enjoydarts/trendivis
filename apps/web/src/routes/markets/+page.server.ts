import { error } from '@sveltejs/kit';
import { renewalEnabled, renewalMarketEdition } from '$lib/server/insights/renewal-store.ts';
import { summarizeInsights } from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';
import { insightsContext, marketSummary, snapshotFor } from '$lib/server/insights/service.ts';
import { MarketImportStore } from '$lib/server/market-import-store.ts';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import { benchmarkNames, readBenchmarkCloses } from '$lib/server/insights/benchmark-history.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform, url }) => {
	const env = platform?.env;
	const market = url.searchParams.get('market') === 'US' ? 'US' : 'JP';
	const context = insightsContext({
		db: env?.DB,
		history: env?.HISTORY,
		insightsMode: env?.INSIGHTS_MODE,
		authOrigin: locals.authOrigin,
		passkeySession: locals.passkeySession
	});
	const years =
		context.mode === 'private'
			? await readExchangeCalendarYears(context.db).catch(() => undefined)
			: undefined;
	const snapshotId = renewalEnabled(env) ? url.searchParams.get('snapshotId') : null;
	const edition = renewalEnabled(env)
		? await renewalMarketEdition(context, market, snapshotId)
		: null;
	if (snapshotId && !edition) error(404, '指定された朝刊の版が見つかりません。');
	const latest = await marketSummary(context, market, years);
	const fixed = snapshotId ? await snapshotFor(context, market, snapshotId) : null;
	const report = fixed
		? {
				...latest,
				...summarizeInsights(fixed),
				id: fixed.id,
				session: fixed.session,
				cutoff: fixed.cutoff,
				scope: fixed.scope,
				sessionState: undefined,
				expectedSession: null
			}
		: latest;
	const indexName = benchmarkNames[market];
	const yearStart = report.session ? report.session.slice(0, 4) + '-01-01' : null;
	const from = report.session ? Number(report.session.slice(0, 4)) - 1 + '-12-15' : null;
	const bars =
		context.mode === 'private' && env?.HISTORY && from && report.session
			? await readBenchmarkCloses(new MarketImportStore(context.db, env.HISTORY), market, {
					from,
					to: report.session
				}).catch(() => [])
			: [];
	const sessions =
		from && report.session
			? (exchangeSessions(market, from, report.session, years)?.map(({ date }) => date) ?? [])
			: [];
	const closes = new Map(bars.map(({ session, close }) => [session, close]));
	const index = bars.length
		? (sessions.length ? sessions : bars.map(({ session }) => session)).map((session) => ({
				session,
				close: closes.get(session) ?? null
			}))
		: [];
	const baseline = yearStart ? sessions.findLast((session) => session < yearStart) : undefined;
	const first = baseline ? closes.get(baseline) : null;
	const last = report.session ? closes.get(report.session) : null;
	const catalog = report.id
		? await snapshotFor(context, market, report.id).catch(() => null)
		: null;
	const volume = { comparable: 0, current: 0, previous: 0 };
	for (const company of catalog?.companies ?? []) {
		if (
			company.averageVolume5 == null ||
			company.priorAverageVolume25 == null ||
			company.priorAverageVolume25 <= 0
		)
			continue;
		volume.comparable++;
		volume.current += company.averageVolume5;
		volume.previous += company.priorAverageVolume25;
	}
	return {
		insightsMode: context.mode,
		market,
		edition,
		report,
		indexName,
		index,
		volume: volume.comparable
			? { comparable: volume.comparable, change: volume.current / volume.previous - 1 }
			: null,
		ytd: first && last ? last / first - 1 : null
	};
};
