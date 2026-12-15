import type { Bar, Instrument } from '@trendivis/contracts';
import {
	exchangeCalendarCoverage,
	exchangeSessions,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketJQuantsPageStore, type JQuantsPagePart } from '../market-jquants-page-store.ts';

export class Jp52WeekArchiveError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'Jp52WeekArchiveError';
	}
}

export interface Jp52WeekArchive {
	session: string;
	cutoff: string;
	expectedSessions: readonly string[];
	instruments: readonly Instrument[];
	histories: ReadonlyMap<string, readonly Bar[]>;
	missingSessions: readonly string[];
	calendarWindowComplete: boolean;
}

interface CompletedScan {
	id: string;
	session: string;
}

const domesticMarkets = new Set(['0111', '0112', '0113']);
const pageColumns = `job_id AS jobId, session_date AS sessionDate, phase,
	input_cursor AS cursor, next_cursor AS nextCursor, ordinal,
	row_count AS rowCount, skipped_count AS skipped, observed_at AS observedAt,
	artifact_key AS key, artifact_sha256 AS hash`;

function validSession(session: string) {
	return (
		/^\d{4}-\d{2}-\d{2}$/.test(session) && Number.isFinite(Date.parse(`${session}T00:00:00.000Z`))
	);
}

function validateCutoff(cutoff: string) {
	const time = Date.parse(cutoff);
	if (!Number.isFinite(time) || new Date(time).toISOString() !== cutoff) {
		throw new Jp52WeekArchiveError('Invalid JP archive cutoff');
	}
}

/** Reads saved daily scan pages for an offline rebuild; never use for request-time rendering. */
export async function readJp52WeekArchive(
	db: D1Database,
	bucket: R2Bucket,
	session: string,
	options: { cutoff: string; calendarYears?: ExchangeCalendarYears }
): Promise<Jp52WeekArchive> {
	if (!validSession(session)) throw new Jp52WeekArchiveError('Invalid JP archive session');
	validateCutoff(options.cutoff);
	const start = new Date(`${session}T00:00:00.000Z`);
	start.setUTCDate(start.getUTCDate() - 363);
	const from = start.toISOString().slice(0, 10);
	const coverage = exchangeCalendarCoverage('JP', options.calendarYears);
	const calendarWindowComplete = from >= coverage.from;
	const coveredFrom = calendarWindowComplete ? from : coverage.from;
	const scheduled = exchangeSessions('JP', coveredFrom, session, options.calendarYears);
	if (!scheduled?.length || scheduled.at(-1)?.date !== session) {
		throw new Jp52WeekArchiveError('JP archive range is outside stored calendar coverage');
	}
	const expectedSessions = scheduled.map(({ date }) => date);
	const scansQuery = await db
		.prepare(
			`SELECT id, session_date AS session
			FROM market_jquants_completed_scans
			WHERE session_date BETWEEN ? AND ? AND completed_at <= ?
			ORDER BY session_date, completed_at, id`
		)
		.bind(coveredFrom, session, options.cutoff)
		.all<CompletedScan>();
	const scansBySession = new Map<string, CompletedScan>();
	for (const scan of scansQuery.results) scansBySession.set(scan.session, scan);
	const currentScan = scansBySession.get(session);
	if (!currentScan) throw new Jp52WeekArchiveError('No completed JP scan is available by cutoff');
	const missingSessions = expectedSessions.filter((date) => !scansBySession.has(date));
	const scanIds = [...new Set([...scansBySession.values()].map(({ id }) => id))];
	const pageRows = await db
		.prepare(
			`SELECT ${pageColumns} FROM market_jquants_pages
			WHERE (phase = 'prices' OR (phase = 'master' AND job_id = ?)) AND observed_at <= ?
			AND job_id IN (SELECT value FROM json_each(?)) ORDER BY session_date, phase, ordinal`
		)
		.bind(currentScan.id, options.cutoff, JSON.stringify(scanIds))
		.all<JQuantsPagePart>();
	const partsByScan = new Map<string, JQuantsPagePart[]>();
	for (const part of pageRows.results) {
		const list = partsByScan.get(part.jobId) ?? [];
		list.push(part);
		partsByScan.set(part.jobId, list);
	}
	const pageStore = new MarketJQuantsPageStore(db, bucket);
	const currentMasterParts = (partsByScan.get(currentScan.id) ?? []).filter(
		(part) => part.phase === 'master'
	);
	if (!currentMasterParts.length)
		throw new Jp52WeekArchiveError('JP scan is missing its master pages');
	const instruments: Instrument[] = [];
	for (const part of currentMasterParts) {
		const page = await pageStore.readPart(part);
		if (page.phase !== 'master') throw new Jp52WeekArchiveError('Invalid JP master page');
		for (const { instrument } of page.items) {
			if (
				instrument?.asset === 'stock' &&
				instrument.provider === 'jquants' &&
				instrument.market === 'JP' &&
				instrument.jquants?.prodCat === '011' &&
				domesticMarkets.has(instrument.jquants.marketCode ?? '')
			)
				instruments.push(instrument);
		}
	}
	if (!instruments.length)
		throw new Jp52WeekArchiveError('JP scan has no classified common shares');
	const instrumentIds = new Set(instruments.map(({ id }) => id));
	const histories = new Map<string, Bar[]>();
	const priceParts = [...partsByScan.values()].flat().filter((part) => part.phase === 'prices');
	for (let offset = 0; offset < priceParts.length; offset += 6) {
		const pages = await Promise.all(
			priceParts.slice(offset, offset + 6).map((part) => pageStore.readPart(part))
		);
		for (const page of pages) {
			if (page.phase !== 'prices') throw new Jp52WeekArchiveError('Invalid JP price page');
			const scan = scansBySession.get(page.sessionDate);
			if (!scan || scan.id !== page.jobId) continue;
			for (const { code, bar } of page.items) {
				const id = `jquants:${code}`;
				if (
					!instrumentIds.has(id) ||
					bar.session !== page.sessionDate ||
					bar.availableAt > options.cutoff
				)
					continue;
				const list = histories.get(id) ?? [];
				list.push(bar);
				histories.set(id, list);
			}
		}
	}
	return {
		session,
		cutoff: options.cutoff,
		expectedSessions,
		instruments,
		histories,
		missingSessions,
		calendarWindowComplete
	};
}
