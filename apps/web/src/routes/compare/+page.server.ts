import type { InsightsSnapshot } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { insightsContext, loadCompanySnapshot, snapshotFor } from '$lib/server/insights/service.ts';
import {
	calculateCloseOnlyIndicators,
	priceAnalysisRange,
	readStoredPriceAnalysis
} from '$lib/server/insights/price-analysis.ts';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, platform, url }) => {
	const env = platform?.env;
	const context = insightsContext({
		db: env?.DB,
		history: env?.HISTORY,
		insightsMode: env?.INSIGHTS_MODE,
		authOrigin: locals.authOrigin,
		passkeySession: locals.passkeySession
	});
	const symbols = [
		...new Set(
			(url.searchParams.get('symbols') ?? '')
				.slice(0, 200)
				.toUpperCase()
				.split(/[\s,、]+/)
				.filter(Boolean)
		)
	].slice(0, 4);
	const period = url.searchParams.get('period') === '1y' ? '1y' : '3m';
	if (!symbols.length) return { symbols, period, items: [], from: null, to: null, missing: [] };

	const catalogs = (
		await Promise.all((['JP', 'US'] as const).map((market) => snapshotFor(context, market)))
	).filter((catalog): catalog is InsightsSnapshot => catalog !== null);
	const years =
		context.mode === 'private'
			? await readExchangeCalendarYears(context.db).catch(() => undefined)
			: undefined;
	const rows = await Promise.all(
		symbols.map(async (symbol) => {
			const [prefix, code] = symbol.includes(':') ? symbol.split(':', 2) : ['', symbol];
			const matches = catalogs.flatMap((catalog) =>
				!prefix || catalog.market === prefix
					? catalog.companies
							.filter(
								(company) =>
									company.code.toUpperCase() === code ||
									(catalog.market === 'JP' && company.code.toUpperCase() === code + '0')
							)
							.map((company) => ({ company, catalog }))
					: []
			);
			if (matches.length !== 1) return null;
			const { company, catalog } = matches[0]!;
			const range = priceAnalysisRange(catalog.session, period);
			const stored =
				context.mode === 'private' && env?.HISTORY
					? await readStoredPriceAnalysis({
							db: context.db,
							bucket: env.HISTORY,
							market: catalog.market,
							instrumentId: company.id,
							session: catalog.session,
							period,
							calendarYears: years
						}).catch(() => null)
					: null;
			const points =
				stored?.basis === 'split_adjusted' && stored.points.length
					? stored.points
					: calculateCloseOnlyIndicators(
							(await loadCompanySnapshot(context, catalog, company.id)).companies[0]?.chart.flatMap(
								({ date, close }) =>
									close === null || date < range.from
										? []
										: [{ session: date, close, volume: null }]
							) ?? []
						);
			return {
				id: company.id,
				code: company.code,
				name: company.name,
				market: catalog.market,
				cutoff: catalog.cutoff,
				points
			};
		})
	);
	const usable = rows.filter(
		(row): row is NonNullable<typeof row> => row !== null && row.points.length > 0
	);
	const found = [...new Map(usable.map((row) => [row.id, row])).values()];
	const maps = found.map((row) => new Map(row.points.map((point) => [point.session, point])));
	const common =
		found[0]?.points
			.map((point) => point.session)
			.filter((session) => maps.every((map) => map.has(session))) ?? [];
	const from = common[0] ?? null;
	const to = common.at(-1) ?? null;
	const calendars =
		from && to
			? [...new Set(found.map(({ market }) => market))].map((market) =>
					exchangeSessions(market, from, to, years)?.map(({ date }) => date)
				)
			: [];
	const schedule = calendars.every((calendar) => calendar !== undefined)
		? calendars[0]?.filter((date) => calendars.every((calendar) => calendar?.includes(date)))
		: undefined;
	const items = found.map(({ id, code, name, market, cutoff }, index) => {
		const map = maps[index]!;
		const first = from ? map.get(from) : undefined;
		const last = to ? map.get(to) : undefined;
		return {
			id,
			code,
			name,
			market,
			cutoff,
			change: first && last && common.length > 1 ? last.close / first.close - 1 : null,
			rsi: last?.rsi14 ?? null,
			volatility: last?.volatility20dPct != null ? last.volatility20dPct / 100 : null,
			trend: last?.sma20 != null ? last.close / last.sma20 - 1 : null,
			points:
				first && common.length > 1
					? (schedule ?? common).map((session) => ({
							session,
							value: map.has(session) ? (map.get(session)!.close / first.close) * 100 : null
						}))
					: []
		};
	});
	return {
		symbols,
		period,
		items,
		from,
		to,
		missing: symbols.filter((_, index) => !rows[index]?.points.length)
	};
};
