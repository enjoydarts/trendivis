import { dailyScreenMetrics } from './daily-screen-metrics.ts';
import type { Bar, Instrument, InsightsCompany, InsightsSnapshot } from '@trendivis/contracts';
import { insightsPriceWindow, insightsSectorName } from '@trendivis/core';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	normalizeJapaneseSplitHistory,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketImportStore } from '../market-import-store.ts';
import { MarketJQuantsPageStore, type JQuantsPagePart } from '../market-jquants-page-store.ts';

export class JpInsightsSnapshotError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'JpInsightsSnapshotError';
	}
}

export class JpInsightsArchiveError extends JpInsightsSnapshotError {
	constructor(message: string) {
		super(message);
		this.name = 'JpInsightsArchiveError';
	}
}

export interface JpInsightsSnapshotInput {
	session: string;
	cutoff: string;
	instruments: readonly Instrument[];
	histories: ReadonlyMap<string, readonly Bar[]>;
	topixChange?: number | null;
	historySessions?: readonly string[];
}

export interface JpInsightsSnapshotOptions {
	/** Opt in to rebuilding the chart from completed captures visible by this UTC cutoff. */
	historyCutoff?: string;
	calendarYears?: ExchangeCalendarYears;
}

const markets = new Set(['0111', '0112', '0113']);

function validSession(value: string) {
	return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
}

function classified(instrument: Instrument) {
	const classification = instrument.jquants;
	if (
		instrument.provider !== 'jquants' ||
		instrument.market !== 'JP' ||
		!classification?.prodCat ||
		!classification.marketCode
	) {
		throw new JpInsightsArchiveError('JP scan lacks verified domestic common-share classification');
	}
	return classification;
}

function companyFrom(instrument: Instrument, input: JpInsightsSnapshotInput): InsightsCompany {
	const classification = classified(instrument);
	const bars = [...(input.histories.get(instrument.id) ?? [])]
		.filter(
			(bar) =>
				bar.session <= input.session && bar.basis === 'raw' && bar.volume !== null && bar.volume > 0
		)
		.sort((a, b) => a.session.localeCompare(b.session))
		.slice(-30);
	const adjusted = normalizeJapaneseSplitHistory(instrument, bars);
	const knownCloses = new Map(
		adjusted
			? adjusted.map(({ session, close }) => [session, close] as const)
			: bars.map(({ session }) => [session, null] as const)
	);
	const chartSessions = input.historySessions ?? bars.map(({ session }) => session);
	const safeChart = chartSessions.map((date) => ({ date, close: knownCloses.get(date) ?? null }));
	const priceWindow = insightsPriceWindow(safeChart);
	const volumeBySession = new Map(
		(adjusted ?? []).map(({ session, volume }) => [session, volume] as const)
	);
	const screenMetrics = dailyScreenMetrics(
		safeChart,
		chartSessions.map((date) => volumeBySession.get(date) ?? null),
		input.topixChange,
		priceWindow.previousAdjustedClose
	);
	const venue = classification.marketCode!;
	return {
		id: instrument.id,
		issuerId: instrument.id,
		code: instrument.symbol,
		name: instrument.localizedNames?.ja ?? instrument.name,
		venue,
		sector: classification.s33Code ?? null,
		sectorName: insightsSectorName('JP', classification.s33Code ?? null),
		close: bars.at(-1)?.session === input.session ? (bars.at(-1)?.close ?? null) : null,
		...priceWindow,
		...screenMetrics,
		dividendPerShare: null,
		revenue: null,
		previousRevenue: null,
		operatingProfit: null,
		previousOperatingProfit: null,
		equityRatio: null,
		peerEquity: null,
		per: null,
		peerPer: null,
		chart: safeChart
	};
}

/** Builds a JP snapshot only from completed-scan master classifications and stored price history. */
export function buildJpInsightsSnapshot(input: JpInsightsSnapshotInput): InsightsSnapshot {
	if (!validSession(input.session) || !Number.isFinite(Date.parse(input.cutoff))) {
		throw new JpInsightsSnapshotError('Invalid JP snapshot cutoff');
	}
	if (
		input.historySessions &&
		(input.historySessions.length === 0 ||
			input.historySessions.length > 30 ||
			input.historySessions.at(-1) !== input.session ||
			input.historySessions.some(
				(date, index) =>
					!validSession(date) ||
					date > input.session ||
					(index > 0 && date <= input.historySessions![index - 1]!)
			))
	)
		throw new JpInsightsSnapshotError('Invalid JP chart session window');
	if (!input.instruments.length)
		throw new JpInsightsSnapshotError('JP completed scan has no classified instruments');
	const seen = new Set<string>();
	const companies = input.instruments.map((instrument) => {
		if (seen.has(instrument.id))
			throw new JpInsightsSnapshotError('Duplicate JP instrument in completed scan');
		seen.add(instrument.id);
		return companyFrom(instrument, input);
	});
	return {
		market: 'JP',
		scope: 'full',
		id: `jquants-jp-${input.session}-${input.cutoff.replace(/[^0-9]/g, '').slice(0, 17)}`,
		session: input.session,
		timeZone: 'Asia/Tokyo',
		cutoff: input.cutoff,
		companies,
		fx: null,
		benchmark: { name: 'TOPIX', change: input.topixChange ?? null }
	};
}

/** Reads only already committed scan pages and imported TOPIX history; it never contacts a provider. */
async function readJpInsightsSnapshotInternal(
	db: D1Database,
	bucket: R2Bucket,
	session: string,
	options: JpInsightsSnapshotOptions
): Promise<InsightsSnapshot> {
	const calendar = exchangeCalendarCoverage('JP', options.calendarYears);
	const sessions = exchangeSessions('JP', calendar.from, session, options.calendarYears);
	const currentSession = sessions?.at(-1);
	const previousSession = sessions?.at(-2);
	if (!currentSession || currentSession.date !== session || !previousSession)
		throw new JpInsightsArchiveError('Requested date is not a covered JP trading session');
	const scans = await db
		.prepare(
			`SELECT id, session_date AS session, completed_at AS completedAt
			FROM market_jquants_completed_scans WHERE session_date = ?
			ORDER BY completed_at DESC LIMIT 1`
		)
		.bind(session)
		.all<{ id: string; session: string; completedAt: string }>();
	const current = scans.results[0];
	if (!current) throw new JpInsightsArchiveError('No completed JP scan is available');
	const previous = await db
		.prepare(
			`SELECT id, session_date AS session, completed_at AS completedAt
			FROM market_jquants_completed_scans WHERE session_date = ?
				AND completed_at <= ?
			ORDER BY completed_at DESC LIMIT 1`
		)
		.bind(previousSession.date, current.completedAt)
		.first<{ id: string; session: string; completedAt: string }>();
	const pages = new MarketJQuantsPageStore(db, bucket);
	const masterParts = await pages.listParts(
		{ jobId: current.id, sessionDate: current.session },
		'master'
	);
	const currentPriceParts = await pages.listParts(
		{ jobId: current.id, sessionDate: current.session },
		'prices'
	);
	const priorPriceParts = previous
		? await pages.listParts({ jobId: previous.id, sessionDate: previous.session }, 'prices')
		: [];
	if (!masterParts.length || !currentPriceParts.length) {
		throw new JpInsightsArchiveError('Completed JP scan is missing required page artifacts');
	}
	const [masterPages, currentPricePages, priorPricePages] = await Promise.all([
		Promise.all(masterParts.map((part) => pages.readPart(part))),
		Promise.all(currentPriceParts.map((part) => pages.readPart(part))),
		Promise.all(priorPriceParts.map((part) => pages.readPart(part)))
	]);
	const instruments: Instrument[] = [];
	for (const page of masterPages) {
		if (page.phase !== 'master')
			throw new JpInsightsSnapshotError('Unexpected JP master page phase');
		for (const entry of page.items) {
			if (entry.instrument) {
				const classification = classified(entry.instrument);
				if (
					entry.instrument.asset === 'stock' &&
					classification.prodCat === '011' &&
					markets.has(classification.marketCode!)
				)
					instruments.push(entry.instrument);
			}
		}
	}
	if (!instruments.length)
		throw new JpInsightsArchiveError('JP scan contains no verified domestic common shares');
	const prices = new Map<string, Bar[]>();
	let pricePages = [...priorPricePages, ...currentPricePages];
	if (options.historyCutoff !== undefined) {
		const cutoffTime = Date.parse(options.historyCutoff);
		if (
			!Number.isFinite(cutoffTime) ||
			new Date(cutoffTime).toISOString() !== options.historyCutoff ||
			cutoffTime < Date.parse(current.completedAt)
		) {
			throw new JpInsightsSnapshotError('Invalid JP history cutoff');
		}
		const cutoff = new Date(cutoffTime).toISOString();
		const windowStart = sessions!.slice(-30)[0]!.date;
		const historyScans = await db
			.prepare(
				`SELECT scan.id, scan.session_date AS session, scan.completed_at AS completedAt
				FROM market_jquants_completed_scans AS scan
				WHERE scan.session_date BETWEEN ?1 AND ?2 AND scan.completed_at <= ?3
				AND scan.completed_at = (
					SELECT max(prior.completed_at) FROM market_jquants_completed_scans AS prior
					WHERE prior.session_date = scan.session_date AND prior.completed_at <= ?3
				)
				ORDER BY scan.session_date`
			)
			.bind(windowStart, current.session, cutoff)
			.all<{ id: string; session: string; completedAt: string }>();
		const scansByDate = new Map(historyScans.results.map((item) => [item.session, item]));
		const historyScansInWindow = sessions!.slice(-30).flatMap(({ date }) => {
			const scan = scansByDate.get(date);
			return scan ? [scan] : [];
		});
		if (historyScansInWindow.length) {
			const ids = historyScansInWindow.map(({ id }) => id);
			const placeholders = ids.map(() => '?').join(',');
			const { results } = await db
				.prepare(
					`SELECT job_id AS jobId, session_date AS sessionDate, phase,
					input_cursor AS cursor, next_cursor AS nextCursor, ordinal,
					row_count AS rowCount, skipped_count AS skipped, observed_at AS observedAt,
					artifact_key AS key, artifact_sha256 AS hash
					FROM market_jquants_pages WHERE phase = 'prices' AND observed_at <= ?
					AND job_id IN (${placeholders}) ORDER BY session_date, ordinal`
				)
				.bind(cutoff, ...ids)
				.all<JQuantsPagePart>();
			const completedPages: Awaited<ReturnType<typeof pages.readPart>>[] = [];
			for (let offset = 0; offset < results.length; offset += 6) {
				completedPages.push(
					...(await Promise.all(
						results.slice(offset, offset + 6).map((part) => pages.readPart(part))
					))
				);
			}
			pricePages = completedPages;
		}
	}
	for (const page of pricePages) {
		if (page.phase !== 'prices')
			throw new JpInsightsSnapshotError('Unexpected JP price page phase');
		for (const { code, bar } of page.items) {
			if (
				bar.availableAt > (options.historyCutoff ?? current.completedAt) ||
				bar.session > current.session
			)
				continue;
			const list = prices.get(`jquants:${code}`) ?? [];
			list.push(bar);
			prices.set(`jquants:${code}`, list);
		}
	}
	const histories = new Map<string, readonly Bar[]>();
	for (const instrument of instruments) {
		histories.set(
			instrument.id,
			(prices.get(instrument.id) ?? []).sort((a, b) => a.session.localeCompare(b.session))
		);
	}
	const topix = await new MarketImportStore(db, bucket).history('jquants:TOPIX', 2, {
		from: previousSession.date,
		to: current.session
	});
	const visibleCutoff = options.historyCutoff ?? current.completedAt;
	const topixBars = (topix?.bars ?? []).filter((bar) => bar.availableAt <= visibleCutoff);
	const currentTopix = topixBars.find(
		(bar) => bar.session === current.session && bar.availableAt <= visibleCutoff
	);
	const priorTopix = topixBars.find(
		(bar) => bar.session === previousSession.date && bar.availableAt <= visibleCutoff
	);
	const topixChange =
		currentTopix?.session === current.session && priorTopix && priorTopix.close > 0
			? currentTopix.close / priorTopix.close - 1
			: null;
	return buildJpInsightsSnapshot({
		session: current.session,
		cutoff: visibleCutoff,
		instruments,
		histories,
		historySessions:
			options.historyCutoff === undefined
				? undefined
				: sessions!.slice(-30).map(({ date }) => date),
		topixChange
	});
}

export async function readJpInsightsSnapshot(
	db: D1Database,
	bucket: R2Bucket,
	session: string,
	options: JpInsightsSnapshotOptions = {}
): Promise<InsightsSnapshot> {
	if (!validSession(session)) throw new JpInsightsSnapshotError('Invalid JP snapshot session');
	try {
		return await readJpInsightsSnapshotInternal(db, bucket, session, options);
	} catch (error) {
		if (error instanceof JpInsightsArchiveError) throw error;
		throw new JpInsightsArchiveError('Stored JP archive could not be verified');
	}
}
