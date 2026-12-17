import { error, fail, redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import { isProviderSession } from '@trendivis/providers';
import { prepareMarketAnalysisInput } from '$lib/server/market-analysis-input.ts';
import { marketIndexChartSeries } from '$lib/server/market-index-chart.ts';
import type { ImportedMarketHistory } from '$lib/server/market-import-store.ts';
import { MarketSplitStore, marketSplitRange } from '$lib/server/market-split-store.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { importedCompanyFor } from '$lib/server/insights/imported-company.ts';
import { supportsPrivateAnalysis } from '$lib/server/v03/private-input.ts';
import type { Actions, PageServerLoad } from './$types';

const monthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export const load: PageServerLoad = async (event) => {
	const { env, store } = requireMarketData(event);
	const { id } = event.params;
	if (id.length > 80 || !/^(jquants|eodhd):/.test(id)) error(404, 'Instrument not found');
	const nativeSox = id === 'eodhd:INDX:SOX';

	const from = event.url.searchParams.get('from');
	const to = event.url.searchParams.get('to');
	const indexDate = nativeSox ? (event.url.searchParams.get('date') ?? '') : '';
	let range: { from: string; to: string } | undefined;
	if (indexDate) {
		if (!isProviderSession(indexDate) || from !== null || to !== null)
			error(400, 'Use a valid index date');
		range = { from: '0000-01-01', to: indexDate };
	} else if (from !== null || to !== null) {
		if (
			!isProviderSession(from) ||
			!isProviderSession(to) ||
			from > to ||
			Date.parse(to) - Date.parse(from) > 30 * 86_400_000
		) {
			error(400, 'Use a date range of up to 31 days');
		}
		range = { from, to };
	}

	if (
		!nativeSox &&
		env.INSIGHTS_MODE === 'private' &&
		event.url.searchParams.get('maintenance') !== '1'
	) {
		const importedCompany = await importedCompanyFor(env.DB, env.HISTORY, id).catch(() => null);
		if (importedCompany) {
			const params = new URLSearchParams({ market: importedCompany.market });
			if (range) {
				params.set('from', range.from);
				params.set('to', range.to);
			}
			redirect(
				307,
				`${resolve('/companies/[id]', { id: importedCompany.id })}?${params}#price-analysis`
			);
		}
	}

	let history: ImportedMarketHistory | null;
	try {
		history = await store.history(id, undefined, range);
	} catch {
		error(503, 'Market data storage is unavailable');
	}
	const first = history?.bars[0];
	const last = history?.bars.at(-1);
	if (!history || !first || !last) error(404, 'Instrument not found');

	let preparation;
	let splitWindow = null;
	let splitHistory = null;
	const splits = new MarketSplitStore(env.DB);
	let historyMonths: string[] = [];
	try {
		const now = new Date().toISOString();
		const prepared = await prepareMarketAnalysisInput(
			store,
			history.instrument,
			last.session,
			now,
			splits
		);
		preparation = prepared.preparation;
		if (preparation.state === 'bars_ready' || preparation.state === 'adjustment_unverified') {
			splitWindow = prepared.splitCoverage?.window ?? null;
		}
		if (preparation.state === 'history_read_limit') {
			historyMonths = await store.listHistoryMonths(id);
		}
		if (
			history.instrument.provider === 'eodhd' &&
			history.instrument.asset !== 'index' &&
			marketSplitRange(splitWindow?.from ?? first.session, splitWindow?.to ?? last.session)
		) {
			const split = await splits.latest(
				id,
				splitWindow?.from ?? first.session,
				splitWindow?.to ?? last.session,
				now
			);
			if (split) {
				splitHistory = {
					from: split.from,
					to: split.to,
					received: split.events.length,
					observedAt: split.observedAt
				};
			}
		}
	} catch {
		error(503, 'Market data storage is unavailable');
	}

	const frames = nativeSox ? marketIndexChartSeries(history) : null;
	const daily =
		frames?.daily ??
		history.bars.map(({ session, open, high, low, close, volume }) => ({
			session,
			open,
			high,
			low,
			close,
			volume,
			sma20: null,
			sma50: null,
			sma200: null,
			rsi14: null,
			macd: null,
			macdSignal: null,
			macdHistogram: null
		}));
	return {
		instrument: history.instrument,
		daily,
		weekly: frames?.weekly,
		monthly: frames?.monthly,
		indexDate,
		sessions: history.totalSessions,
		firstSession: first.session,
		lastSession: last.session,
		lastObservedAt: history.lastObservedAt,
		limited: history.limited,
		preparation,
		supportsPrivateAnalysis: supportsPrivateAnalysis(history.instrument),
		splitWindow,
		splitHistory,
		historyMonths
	};
};

export const actions = {
	compact: async (event) => {
		const { store } = requireMarketData(event);
		const { id } = event.params;
		if (id.length > 80 || !/^(jquants|eodhd):/.test(id)) error(404, 'Instrument not found');
		const body = await event.request.formData().catch(() => null);
		const month = body?.get('month');
		if (typeof month !== 'string' || !monthPattern.test(month))
			return fail(400, { compactError: 'invalid' } as const);
		try {
			const result = await store.compactMonth(id, month);
			return { compaction: { month, result: result.status } };
		} catch {
			return fail(503, { compactError: 'unavailable' } as const);
		}
	}
} satisfies Actions;
