import type { InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { readExchangeCalendarYears } from '../market-calendar-years.ts';
import { MarketImportStore } from '../market-import-store.ts';
import { compareBenchmarkReturns } from '../insights/benchmark-history.ts';
import {
	calculateCloseOnlyIndicators,
	latestPriceIndicators,
	PRICE_ANALYSIS_INDICATOR_VERSION,
	readStoredPriceAnalysis,
	type StoredPricePoint
} from '../insights/price-analysis.ts';
import { InsightsSnapshotStore } from '../insights/snapshot-store.ts';

export const analysisKinds = [
	'market',
	'index',
	'sector',
	'instrument',
	'comparison',
	'historical',
	'verification'
] as const;
export type AnalysisKind = (typeof analysisKinds)[number];
export type AnalysisRequest = {
	kind: AnalysisKind;
	market: InsightsMarket;
	subjects: string[];
	asOf?: string;
};
export type ChartPoint = { session: string; close: number | null };
export type Evidence = {
	value: number | null;
	unit: string;
	session_date: string;
	chart_key?: string;
	level_kind?: 'support' | 'resistance';
};
export type MarketContext = {
	context_version: '1.0';
	kind: AnalysisKind;
	market: InsightsMarket;
	subjects: string[];
	session_date: string;
	as_of: string;
	adjustment_basis: 'raw' | 'split_adjusted' | 'market_aggregate';
	evidence: Record<string, Evidence>;
	missing: { key: string; reason: string }[];
	datasets: string[];
	series?: ChartPoint[][];
	source_ids: string[];
	indicator_version: typeof PRICE_ANALYSIS_INDICATOR_VERSION;
};
export class AnalysisInputError extends Error {}

function relativeChange(points: ChartPoint[], period: number) {
	const first = points.at(-period - 1)?.close;
	const last = points.at(-1)?.close;
	return first && last && points.slice(-period - 1).every(({ close }) => close !== null)
		? (last / first - 1) * 100
		: null;
}

function dailyChanges(companies: InsightsSnapshot['companies']) {
	return companies.flatMap(({ close, previousAdjustedClose }) =>
		close !== null && previousAdjustedClose && previousAdjustedClose > 0
			? [(close / previousAdjustedClose - 1) * 100]
			: []
	);
}

function average(values: readonly number[]) {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export async function buildMarketContext(
	db: D1Database,
	history: R2Bucket,
	request: AnalysisRequest
) {
	const store = new InsightsSnapshotStore(db, history);
	const historical = request.kind === 'historical';
	const market = request.market;
	const subject = request.subjects[0];
	const index = request.kind === 'index';
	const snapshot = historical
		? await historicalSnapshot(db, store, market, request.asOf)
		: index
			? null
			: await store.getLatestCatalog(market);
	if (!snapshot && !index) throw new AnalysisInputError('対象取引日の保存済み集計がありません。');
	const settlement = snapshot ?? (await store.getLatestSummary(market));
	const session = settlement?.session;
	if (!settlement || !session) throw new AnalysisInputError('対象市場の確定取引日がありません。');
	const asOf = settlement.cutoff;
	const context: MarketContext = {
		context_version: '1.0',
		indicator_version: PRICE_ANALYSIS_INDICATOR_VERSION,
		kind: request.kind,
		market,
		subjects: request.subjects,
		session_date: session,
		as_of: asOf,
		adjustment_basis: 'split_adjusted',
		evidence: {},
		missing: [],
		datasets: [
			index
				? market === 'JP'
					? 'jp-index'
					: 'us-index'
				: market === 'JP'
					? 'jp-equity'
					: 'us-equity'
		],
		source_ids: snapshot ? [snapshot.id] : []
	};
	const charts: { id: string; points: ChartPoint[] }[] = [];
	const benchmarkId = market === 'JP' ? 'jquants:TOPIX' : 'eodhd:INDX:GSPC';
	const indexDataset = market === 'JP' ? 'jp-index' : 'us-index';
	const add = (
		key: string,
		value: number | null | undefined,
		unit: string,
		chartKey?: string,
		date = session,
		levelKind?: Evidence['level_kind']
	) => {
		if (value == null || !Number.isFinite(value)) {
			context.missing.push({ key, reason: 'insufficient_verified_data' });
			return;
		}
		context.evidence[key] = {
			value,
			unit,
			session_date: date,
			chart_key: chartKey,
			level_kind: levelKind
		};
	};
	const years = await readExchangeCalendarYears(db);
	const currency = market === 'JP' ? 'JPY' : 'USD';
	if (index) {
		const id =
			market === 'JP' && subject === 'TOPIX'
				? 'jquants:TOPIX'
				: market === 'US' && subject === 'SP500'
					? 'eodhd:INDX:GSPC'
					: null;
		if (!id) throw new AnalysisInputError('指定指数の保存経路を確認できません。');
		const start = new Date(`${session}T00:00:00Z`);
		start.setUTCDate(start.getUTCDate() - 400);
		const stored = await new MarketImportStore(db, history).history(id, 260, {
			from: start.toISOString().slice(0, 10),
			to: session
		});
		const bars =
			stored?.bars.filter((bar) => bar.session <= session && bar.availableAt <= asOf) ?? [];
		const basis = bars.at(-1)?.basis;
		if (bars.at(-1)?.session !== session || bars.some((bar) => bar.basis !== basis))
			throw new AnalysisInputError('対象取引日の同一基準の指数履歴がありません。');
		context.adjustment_basis = basis === 'split_adjusted' ? 'split_adjusted' : 'raw';
		context.source_ids.push(id);
		const timeline = exchangeSessions(market, bars[0]!.session, session, years)?.map(
			({ date }) => date
		);
		const bySession = new Map(bars.map((bar) => [bar.session, bar.close]));
		const points: ChartPoint[] = (timeline ?? [...bySession.keys()]).map((session) => ({
			session,
			close: bySession.get(session) ?? null
		}));
		charts.push({ id, points });
		add('close', points.at(-1)?.close, 'index', 'price');
		add('return_20', timeline ? relativeChange(points, 20) : null, '%', 'price');
		const indexIndicators = timeline
			? calculateCloseOnlyIndicators(
					bars.map(({ session, close }) => ({ session, close, volume: null })),
					timeline
				).at(-1)
			: undefined;
		add('sma20', indexIndicators?.sma20, 'index', 'sma20');
		add('sma50', indexIndicators?.sma50, 'index', 'sma50');
		add('rsi14', indexIndicators?.rsi14, 'index', 'rsi14');
	} else if (request.kind === 'market' || request.kind === 'sector') {
		context.adjustment_basis = 'market_aggregate';
		const roster = snapshot!.companies.filter(
			({ sector }) => request.kind === 'market' || sector === subject
		);
		if (!roster.length) throw new AnalysisInputError('保存集計に対象業種がありません。');
		const changes = dailyChanges(roster);
		const advances = changes.filter((n) => n > 0).length;
		const declines = changes.filter((n) => n < 0).length;
		const weighted = average(changes);
		add('universe_count', roster.length, 'count');
		add('comparable_count', changes.length, 'count');
		add('missing_count', roster.length - changes.length, 'count');
		add('advancers', changes.length ? advances : null, 'count', 'breadth');
		add('decliners', changes.length ? declines : null, 'count', 'breadth');
		add('advance_share', changes.length ? (advances / changes.length) * 100 : null, '%', 'breadth');
		add(
			'unchanged',
			changes.length ? changes.filter((n) => n === 0).length : null,
			'count',
			'breadth'
		);
		add('equal_weight_daily', weighted, '%', 'breadth');
		if (request.kind === 'sector') {
			const broad = average(dailyChanges(snapshot!.companies));
			add(
				'sector_minus_market',
				broad !== null && weighted !== null ? weighted - broad : null,
				'percentage_points',
				'breadth'
			);
		}
		const ordered = changes.toSorted((a, b) => a - b);
		const midpoint = Math.floor(ordered.length / 2);
		add(
			'median_daily_change',
			ordered.length % 2
				? ordered[midpoint]
				: ordered.length
					? (ordered[midpoint - 1]! + ordered[midpoint]!) / 2
					: null,
			'%',
			'breadth'
		);
	} else if (request.kind === 'verification') {
		throw new AnalysisInputError('検証では既存の分析結果を指定してください。');
	} else {
		const subjects = request.kind === 'comparison' || historical ? request.subjects : [subject];
		if (!subject || (request.kind === 'comparison' && subjects.length < 2))
			throw new AnalysisInputError('分析対象の銘柄を指定してください。');
		for (const [index, id] of subjects.entries()) {
			const company = snapshot!.companies.find((entry) => entry.id === id);
			if (!company) throw new AnalysisInputError('対象取引日に保存された銘柄がありません。');
			const full = historical
				? company
				: await store.getCompany(market, snapshot!.id, snapshot!.companies.indexOf(company), id);
			let points: ChartPoint[] = (full?.chart ?? [])
				.filter(({ date }) => date <= session)
				.map(({ date, close }) => ({ session: date, close }));
			let archivedIndicators: StoredPricePoint[] | null = null;
			if (!historical) {
				const stored = await readStoredPriceAnalysis({
					db,
					bucket: history,
					market,
					instrumentId: id,
					session,
					period: '1y',
					calendarYears: years
				});
				if (stored.basis === 'split_adjusted' && stored.points.at(-1)?.session === session) {
					const bySession = new Map(stored.points.map(({ session, close }) => [session, close]));
					points = (stored.timeline ?? [...bySession.keys()]).map((session) => ({
						session,
						close: bySession.get(session) ?? null
					}));
					if (stored.timeline) archivedIndicators = stored.points;
				}
			}
			if (!points.length || points.at(-1)?.session !== session || points.at(-1)?.close == null)
				throw new AnalysisInputError('確定終値を確認できません。');
			const expected = exchangeSessions(market, points[0]!.session, session, years)?.map(
				({ date }) => date
			);
			if (expected) {
				const bySession = new Map(points.map(({ session, close }) => [session, close]));
				points = expected.map((session) => ({ session, close: bySession.get(session) ?? null }));
			}
			charts.push({ id, points });
			const prefix = subjects.length === 1 ? '' : `subject_${index + 1}_`;
			add(prefix + 'close', points.at(-1)?.close, currency, 'price');
			add(prefix + 'return_20', expected ? relativeChange(points, 20) : null, '%', 'price');
			if (expected) {
				const series =
					archivedIndicators ??
					calculateCloseOnlyIndicators(
						points.flatMap((bar) =>
							bar.close === null ? [] : [{ ...bar, close: bar.close, volume: null }]
						),
						expected
					);
				const indicators = latestPriceIndicators(series);
				for (const [key, unit, chart] of [
					['sma5', currency, ''],
					['sma20', currency, 'sma20'],
					['sma25', currency, ''],
					['sma50', currency, 'sma50'],
					['sma75', currency, ''],
					['sma200', currency, 'sma200'],
					['rsi14', 'index', 'rsi14'],
					['macdHistogram', currency, 'macd'],
					['adx14', 'index', 'adx14'],
					['atr14', currency, 'atr14'],
					['plusDi14', 'index', ''],
					['minusDi14', 'index', ''],
					['atrPct', '%', ''],
					['volatility20dPct', '%', ''],
					['rvol20', 'ratio', ''],
					['roc5Pct', '%', ''],
					['roc20Pct', '%', ''],
					['sma20DeviationPct', '%', 'sma20'],
					['sma50DeviationPct', '%', 'sma50'],
					['sma200DeviationPct', '%', 'sma200'],
					['stochasticK14', 'index', ''],
					['stochasticD3', 'index', ''],
					['bbUpper', currency, 'bollinger'],
					['bbLower', currency, 'bollinger'],
					['high52w', currency, 'price'],
					['low52w', currency, 'price']
				] as const) {
					const indicator = indicators[key];
					add(
						prefix + key,
						indicator?.session === session ? indicator.value : null,
						unit,
						chart || undefined
					);
				}
				const latest = series.at(-1);
				add(
					prefix + 'swingHigh3',
					latest?.swingHigh3,
					currency,
					'price',
					latest?.swingHigh3Session ?? session,
					'resistance'
				);
				add(
					prefix + 'swingLow3',
					latest?.swingLow3,
					currency,
					'price',
					latest?.swingLow3Session ?? session,
					'support'
				);
			}
		}
		if (subjects.length > 1) {
			const common = charts[0]!.points.filter(
				({ session, close }) =>
					close != null &&
					charts
						.slice(1)
						.every(({ points }) =>
							points.some((point) => point.session === session && point.close != null)
						)
			);
			const from = common[0]?.session;
			for (const [index, chart] of charts.entries()) {
				const initial = chart.points.find(({ session }) => session === from)?.close;
				const final = chart.points.at(-1)?.close;
				add(
					`subject_${index + 1}_common_return`,
					initial && final ? (final / initial - 1) * 100 : null,
					'%',
					'price'
				);
			}
		}
		if (request.kind === 'instrument') {
			const recent = charts[0]!.points.slice(-21);
			const from = recent[0]?.session ?? session;
			const benchmark = await new MarketImportStore(db, history)
				.history(benchmarkId, 21, { from, to: session })
				.catch(() => null);
			const verified = benchmark?.bars.filter(({ availableAt }) => availableAt <= asOf) ?? [];
			const match = compareBenchmarkReturns(recent, verified);
			if (
				recent.length === 21 &&
				recent.every(({ close }) => close !== null) &&
				verified.length === 21 &&
				match?.from === from &&
				match.to === session
			) {
				add('benchmark_relative_20', match.difference * 100, 'percentage_points', 'price');
				add('benchmark_return_20', match.benchmarkReturn * 100, '%');
				context.source_ids.push(benchmarkId);
				context.datasets.push(indexDataset);
			} else {
				add('benchmark_relative_20', null, 'percentage_points');
			}
		}
	}
	if (Object.keys(context.evidence).length === 0)
		throw new AnalysisInputError('分析に使える確定値がありません。');
	context.series = charts.map(({ points }) => points.slice(-20));
	return { context, charts };
}

async function historicalSnapshot(
	db: D1Database,
	store: InsightsSnapshotStore,
	market: InsightsMarket,
	asOf?: string
): Promise<InsightsSnapshot | null> {
	if (!asOf || asOf > new Date().toISOString())
		throw new AnalysisInputError('過去の基準日時を指定してください。');
	const row = await db
		.prepare(
			`SELECT snapshot_id FROM insights_snapshots WHERE mode = 'private' AND status = 'complete'
		 AND market = ? AND source_cutoff <= ? AND session <= ? ORDER BY session DESC, source_cutoff DESC, sequence DESC LIMIT 1`
		)
		.bind(market, asOf, asOf.slice(0, 10))
		.first<string>('snapshot_id');
	return row ? store.get(market, row) : null;
}
