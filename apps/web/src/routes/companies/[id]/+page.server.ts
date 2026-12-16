import { getObservation } from '$lib/server/insights/renewal-observations.ts';
import { readRelatedNews } from '$lib/server/insights/renewal-news.ts';
import { renewalEnabled, renewalEvent } from '$lib/server/insights/renewal-store.ts';
import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { Actions, PageServerLoad } from './$types';
import type { InsightsMarket } from '@trendivis/contracts';
import { exchangeSessions, isProviderSession } from '@trendivis/providers';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import { MarketImportStore } from '$lib/server/market-import-store.ts';
import { importedInstrumentProfile } from '$lib/server/insights/imported-instrument-profile.ts';
import type { AiRunDetailData } from '$lib/insights/ai-run-detail.ts';
import {
	compareBenchmarkReturns,
	benchmarkNames,
	readBenchmarkCloses
} from '$lib/server/insights/benchmark-history.ts';
import {
	calculateCloseOnlyIndicators,
	isPriceAnalysisPeriod,
	latestPriceIndicators,
	priceAnalysisRange,
	readStoredPriceAnalysis
} from '$lib/server/insights/price-analysis.ts';
import {
	InsightsError,
	companyCatalogFor,
	insightsContext,
	listSaved,
	loadCompanySnapshot,
	markSavedSeen,
	pageSnapshot,
	parseFilters,
	saveCompany,
	searchCompany,
	snapshotFor,
	toPageResult,
	updateSavedMemo
} from '$lib/server/insights/service.ts';

function context(event: RequestEvent) {
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

async function selectedMarket(
	event: RequestEvent,
	service: ReturnType<typeof insightsContext>,
	id: string
): Promise<InsightsMarket> {
	const requested = event.url.searchParams.get('market');
	if (requested === 'JP' || requested === 'US') return requested;
	if (id.startsWith('jquants:')) return 'JP';
	if (id.startsWith('us:') || id.startsWith('eodhd:US:')) return 'US';
	const markets = await Promise.all(
		(['JP', 'US'] as const).map((market) => snapshotFor(service, market))
	);
	const matches = markets.filter((snapshot) =>
		snapshot?.companies.some((company) => company.id === id)
	);
	if (matches.length === 1 && matches[0]) return matches[0].market;
	throw new InsightsError(400, 'market_required', 'Select the company market');
}

export const load: PageServerLoad = async (event) => {
	try {
		const service = context(event);
		const market = await selectedMarket(event, service, event.params.id);
		const id = event.params.id;
		const querySnapshot = event.url.searchParams.get('snapshotId');
		const observationId = event.url.searchParams.get('observation');
		const observation =
			observationId && renewalEnabled(event.platform?.env)
				? await getObservation(service.db, service.owner, service.mode, observationId)
				: null;
		if (
			observationId &&
			(!observation || observation.instrumentId !== id || observation.market !== market)
		)
			error(404, '指定された銘柄の観察が見つかりません。');
		const explicitEvent = event.url.searchParams.get('event');
		if (explicitEvent && observation?.eventId && explicitEvent !== observation.eventId)
			error(409, '変化と観察の指定が一致しません。');
		const evidenceId = explicitEvent ?? observation?.eventId;
		const change =
			observation?.evidence ??
			(evidenceId && renewalEnabled(event.platform?.env)
				? await renewalEvent(service, evidenceId)
				: null);
		if (evidenceId && (!change || change.instrumentId !== id || change.market !== market))
			error(404, '指定された銘柄の変化が見つかりませんでした。');
		if (change && querySnapshot && querySnapshot !== change.snapshotId)
			error(409, '変化と集計版の指定が一致しません。');
		const requestedSnapshot = change?.snapshotId ?? querySnapshot ?? undefined;
		const db = event.platform?.env.DB;
		const bucket = event.platform?.env.HISTORY;
		const detail = await (async () => {
			try {
				const { catalog, archivedProfile } = await companyCatalogFor(
					service,
					market,
					id,
					requestedSnapshot
				);
				return {
					snapshot: await loadCompanySnapshot(service, catalog, id),
					archivedProfile,
					importedProfile: null
				};
			} catch (cause) {
				if (
					requestedSnapshot === undefined &&
					service.mode === 'private' &&
					db &&
					bucket &&
					cause instanceof InsightsError &&
					(cause.code === 'company_not_found' || cause.code === 'market_preparing')
				) {
					const imported = await importedInstrumentProfile(
						db,
						bucket,
						market,
						id,
						event.locals.locale
					);
					if (imported) {
						const { snapshot, ...importedProfile } = imported;
						return { snapshot, archivedProfile: false, importedProfile };
					}
				}
				throw cause;
			}
		})();
		const { snapshot, archivedProfile, importedProfile } = detail;
		const storedId = importedProfile && snapshot.companies[0]?.id;
		if (storedId && storedId !== id)
			redirect(
				307,
				`${resolve('/companies/[id]', { id: storedId })}${event.url.search}#price-analysis`
			);
		const runId = event.url.searchParams.get('analysis');
		const selectedAiRun =
			service.mode === 'private' && !importedProfile && runId && /^[0-9a-f-]{36}$/.test(runId)
				? event
						.fetch('/api/v1/insights/analyses/' + encodeURIComponent(runId))
						.then(async (response) => {
							if (!response.ok) return null;
							const run = (await response.json()) as AiRunDetailData;
							return run.context.kind === 'instrument' &&
								run.context.market === market &&
								run.context.subjects.length === 1 &&
								run.context.subjects[0] === event.params.id
								? run
								: null;
						})
						.catch(() => null)
				: null;
		const params = new URLSearchParams(event.url.searchParams);
		params.set('market', market);
		if (importedProfile) params.delete('goals');
		const filters = parseFilters(params);
		const found = searchCompany(snapshot, event.params.id, filters);
		const company = toPageResult(market, snapshot, found.result, true);
		const latestYear = Number(snapshot.session.slice(0, 4));
		const requestedYear = Number(event.url.searchParams.get('year') ?? latestYear);
		const historyYear =
			Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= latestYear
				? requestedYear
				: latestYear;
		const latestMonth = historyYear === latestYear ? Number(snapshot.session.slice(5, 7)) : 12;
		const requestedMonth = Number(
			event.url.searchParams.get('month') ?? snapshot.session.slice(5, 7)
		);
		const historyMonth =
			Number.isInteger(requestedMonth) && requestedMonth >= 1 && requestedMonth <= latestMonth
				? requestedMonth
				: latestMonth;
		const monthFrom = `${historyYear}-${String(historyMonth).padStart(2, '0')}-01`;
		const monthEnd = new Date(Date.UTC(historyYear, historyMonth, 0)).toISOString().slice(0, 10);
		const monthTo =
			historyYear === latestYear && historyMonth === latestMonth ? snapshot.session : monthEnd;
		const requestedPeriod = params.get('period');
		const fromParam = params.get('from');
		const toParam = params.get('to');
		const requestedRange =
			isProviderSession(fromParam) &&
			isProviderSession(toParam) &&
			(!change || toParam <= change.session) &&
			fromParam <= toParam &&
			Date.parse(toParam) - Date.parse(fromParam) <= 366 * 86_400_000
				? { from: fromParam, to: toParam }
				: null;
		const explicitPeriod = isPriceAnalysisPeriod(requestedPeriod);
		const period = explicitPeriod ? requestedPeriod : '3m';
		const archiveRange = !explicitPeriod && (params.has('year') || params.has('month'));
		const historyPeriod = requestedRange ? 'range' : archiveRange ? 'archive' : period;
		const { from, to } =
			requestedRange ??
			(archiveRange
				? { from: monthFrom, to: monthTo }
				: priceAnalysisRange(snapshot.session, period));
		const snapshotChart = company.company.chart;
		let historicalChart = snapshotChart.filter(({ session }) => session >= from && session <= to);
		const readArchive =
			importedProfile ||
			requestedRange ||
			archiveRange ||
			explicitPeriod ||
			!historicalChart.some(({ close }) => close !== null);
		const snapshotBasis = importedProfile?.basis ?? 'split_adjusted';
		let historyBasis: 'split_adjusted' | 'raw' = snapshotBasis;
		let historyExpectedSessions: number | null = null;
		const analysisRange = priceAnalysisRange(to < snapshot.session ? to : snapshot.session, '1y', {
			includeStart: true
		});
		if (from < analysisRange.from) analysisRange.from = from;
		const snapshotHistory = snapshotChart.filter(
			({ session }) => session >= analysisRange.from && session <= to
		);
		const storedAnalysis =
			!change && service.mode === 'private' && db && bucket
				? readExchangeCalendarYears(db)
						.catch(() => undefined)
						.then((calendarYears) =>
							readStoredPriceAnalysis({
								db,
								bucket,
								market,
								instrumentId: company.company.id,
								session: snapshot.session,
								period: '1y',
								range: analysisRange,
								calendarYears
							})
						)
						.catch(() => {
							console.warn('Could not load stored company price analysis');
							return null;
						})
				: null;
		const archiveForView = storedAnalysis?.then((analysis) => {
			if (!analysis) return null;
			return {
				basis: analysis.basis,
				points: analysis.points.filter(({ session }) => session >= from && session <= to),
				indicatorPoints: analysis.points,
				timeline: analysis.timeline?.filter((session) => session >= from && session <= to)
			};
		});
		if (readArchive && archiveForView) {
			const analysis = await archiveForView;
			if (analysis) {
				if (analysis.points.length) {
					historicalChart = analysis.points.map(({ session, close }) => ({ session, close }));
					historyBasis = analysis.basis;
				}
				if (analysis.timeline?.length) {
					historyExpectedSessions = analysis.timeline.length;
					const closes = new Map(historicalChart.map(({ session, close }) => [session, close]));
					historicalChart = analysis.timeline.map((session) => ({
						session,
						close: closes.get(session) ?? null
					}));
				}
			}
		}
		const snapshotPrices = snapshotHistory.flatMap(({ session, close }) =>
			close === null ? [] : [{ session, close, volume: null }]
		);
		const snapshotLatest = snapshotPrices.at(-1);
		const priceAnalysis = (archive: Awaited<typeof archiveForView>) => {
			const latest = archive?.indicatorPoints.at(-1);
			if (archive && latest && (!snapshotLatest || latest.session >= snapshotLatest.session)) {
				return {
					basis: archive.basis,
					asOf: latest.session,
					indicators: latestPriceIndicators(archive.indicatorPoints),
					series: archive.indicatorPoints.filter(({ session }) => session >= from && session <= to),
					timeline: archive.timeline
				};
			}
			if (!snapshotLatest || snapshotLatest.session < from) return null;
			const calendar = exchangeSessions(market, analysisRange.from, to)?.map(({ date }) => date);
			const snapshotPoints = calculateCloseOnlyIndicators(
				snapshotPrices,
				calendar ?? snapshotHistory.map(({ session }) => session)
			);
			return {
				basis: snapshotBasis,
				asOf: snapshotLatest.session,
				indicators: latestPriceIndicators(snapshotPoints),
				series: snapshotPoints.filter(({ session }) => session >= from && session <= to),
				timeline: calendar?.filter((session) => session >= from && session <= to)
			};
		};
		const saved = importedProfile
			? undefined
			: (await listSaved(service)).find((item) => item.market === market && item.company.id === id);
		const evidence = found.result.checks.map((check) => ({
			evidenceId: check.evidenceId,
			goal: check.goal,
			state: check.state,
			reason: check.reason,
			value: check.value,
			threshold: check.threshold,
			formula: evidenceFormula(check.goal, market, filters.budgetUsd !== undefined),
			period: evidencePeriod(check.goal, market),
			provider:
				service.mode === 'demo'
					? '合成デモデータ'
					: market === 'JP'
						? 'J-Quants 保存データ'
						: '取り込んだ米国株データ',
			observedAt: snapshot.cutoff
		}));
		const benchmarkComparison =
			!change && service.mode === 'private' && db && bucket && historyBasis === 'split_adjusted'
				? compareBenchmarkReturns(
						historicalChart.map(({ session, close }) => ({ session, close })),
						await readBenchmarkCloses(new MarketImportStore(db, bucket), market, {
							from,
							to
						}).catch(() => [])
					)
				: null;
		const news =
			event.platform?.env.RENEWAL_NEWS === 'enabled' &&
			service.mode === 'private' &&
			!importedProfile
				? readExchangeCalendarYears(service.db)
						.then((years) => {
							const session = exchangeSessions(
								market,
								snapshot.session,
								snapshot.session,
								years
							)?.[0];
							return session
								? readRelatedNews(service.db, service.owner, {
										market,
										instrumentId: id,
										closeAt: session.closesAt
									})
								: [];
						})
						.catch(() => [])
				: null;

		return {
			mode: service.mode,
			change,
			news,
			market,
			archivedProfile,
			importedProfile,
			snapshot: pageSnapshot(snapshot),
			company,
			aiRun: await selectedAiRun,
			aiRunRequested: Boolean(runId),
			historyYear,
			historyMonth,
			historyPeriod,
			historyFrom: from,
			historyTo: to,
			archiveRange,
			historicalChart,
			historyBasis,
			historyExpectedSessions,
			priceAnalysis: archiveForView ? archiveForView.then(priceAnalysis) : priceAnalysis(null),
			evidence,
			benchmarkComparison: benchmarkComparison
				? { ...benchmarkComparison, name: benchmarkNames[market] }
				: null,
			filters,
			isSaved: Boolean(saved),
			memo: saved?.memo ?? '',
			version: saved?.version ?? null,
			savedSnapshotId: saved?.snapshotId ?? null,
			seenSnapshotId: saved?.seenSnapshotId ?? null
		};
	} catch (cause) {
		if (cause instanceof InsightsError) error(cause.status, cause.message);
		throw cause;
	}
};

export const actions = {
	save: async (event) => {
		const form = await event.request.formData();
		try {
			const goals = form
				.getAll('goals')
				.flatMap((value) => String(value).split(','))
				.filter(Boolean);
			const result = await saveCompany(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				snapshotId: String(form.get('snapshotId') ?? ''),
				goals,
				budgetYen: form.has('budgetYen') ? String(form.get('budgetYen')) : undefined,
				budgetUsd: form.has('budgetUsd') ? String(form.get('budgetUsd')) : undefined
			});
			return result;
		} catch (cause) {
			const market = String(form.get('market') ?? '');
			const instrumentId = String(form.get('instrumentId') ?? '');
			if (cause instanceof InsightsError)
				return fail(cause.status, { saved: false, market, instrumentId, message: cause.message });
			return fail(503, { saved: false, market, instrumentId, message: '保存できませんでした。' });
		}
	},
	seen: async (event) => {
		const form = await event.request.formData();
		try {
			const result = await markSavedSeen(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				snapshotId: String(form.get('snapshotId') ?? '')
			});
			return result;
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, { seen: false, message: cause.message });
			return fail(503, { seen: false, message: '確認状態を更新できませんでした。' });
		}
	},
	updateMemo: async (event) => {
		const form = await event.request.formData();
		try {
			const result = await updateSavedMemo(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				version: Number(form.get('version')),
				memo: String(form.get('memo') ?? '')
			});
			return { updated: true, ...result };
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, {
					updated: false,
					message: cause.message,
					memo: String(form.get('memo') ?? '')
				});
			return fail(503, {
				updated: false,
				message: 'メモを保存できませんでした。',
				memo: String(form.get('memo') ?? '')
			});
		}
	}
} satisfies Actions;

function evidenceFormula(goal: string, market: InsightsMarket, usdBudget: boolean) {
	switch (goal) {
		case 'B':
			return market === 'JP'
				? '終値 × 100株 ≤ 予算'
				: usdBudget
					? '終値 × 1株 ≤ 米ドル予算'
					: '終値 × 1株 × USD/JPY ≤ 円予算';
		case 'D':
			return '対象期間の1株配当合計 ÷ 基準日の終値';
		case 'G':
			return '売上高と営業利益が、それぞれ前期比5%以上';
		case 'F':
			return '自己資本比率 ≥ 40% かつ同業中央値以上';
		case 'V':
			return '0 < 実績PER ≤ 同業中央値 × 0.8';
		case 'T':
			return '当日終値 > 25日平均 > 5取引日前の25日平均';
		default:
			return '';
	}
}

function evidencePeriod(goal: string, market: InsightsMarket) {
	if (goal === 'D' && market === 'US') return '基準日の直前12か月、権利落ち日ベース';
	if (goal === 'D') return '直近通期';
	if (goal === 'G' || goal === 'F') return '直近通期と前期';
	if (goal === 'T') return '基準日と直近30取引日';
	return '基準日';
}
