import type { Bar, Instrument, Market, MarketFilter, Outcome, Signal } from '@trendivis/contracts';
import { chartSeries, replay, RULE_VERSION, summarizeOutcomes } from '@trendivis/core';
import {
	fixtureCalendar,
	FIXTURE_CUTOFF,
	FIXTURE_REVISION,
	FIXTURE_EVALUATION
} from '@trendivis/providers';
import type {
	DashboardData,
	MarketStatus,
	SignalDetailData,
	SignalFilters,
	SignalListData,
	SignalRow
} from '../workbench.ts';
import { loadFixture, type FixtureSeries } from './fixture-data.ts';
import { executeOutcomeJob } from './outcome-job.ts';
import { readHistory, storeHistory, type HistoryBucket, type Manifest } from './history.ts';

interface FixtureRun {
	id: string;
	mode: 'fixture';
	market: Market;
	status: 'complete';
	session: string;
	asOf: string;
	evaluatedAt: string;
	revision: string;
	ruleVersion: string;
	signalCount: number;
	pageCount: number;
	sessionCount: number;
}

type InstrumentRow = { instrument_json: string };
type SignalRecord = InstrumentRow & { signal_json: string };

const markets = ['US', 'JP'] as const;
const pageLimit = 100;

export function isFixtureRequest(
	url: URL,
	mode: string | undefined,
	clientAddress?: string | null
): boolean {
	return (
		mode === 'enabled' &&
		['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
		(!clientAddress || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(clientAddress))
	);
}

export function isMarket(value: unknown): value is Market {
	return value === 'US' || value === 'JP';
}

export function marketFilter(value: unknown): MarketFilter {
	return isMarket(value) ? value : 'all';
}

export function isSessionDate(value: string): boolean {
	const date = new Date(value);
	return (
		/^\d{4}-\d{2}-\d{2}$/.test(value) &&
		Number.isFinite(date.getTime()) &&
		date.toISOString().startsWith(value)
	);
}

export class IdempotencyConflict extends Error {
	override name = 'IdempotencyConflict';
}

export class InvalidCursor extends Error {
	override name = 'InvalidCursor';
}

function cursorOffset(value: string | null): number {
	if (!value) return 0;
	try {
		const payload = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
		if (/^fixture:[1-9]\d{0,5}$/.test(payload)) return Number(payload.slice('fixture:'.length));
	} catch {
		// A malformed opaque cursor always produces the same API error.
	}
	throw new InvalidCursor('Invalid cursor');
}

function nextCursor(offset: number): string {
	return btoa(`fixture:${offset}`).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function scanId(market: Market): string {
	return `fixture-${market.toLowerCase()}-${FIXTURE_CUTOFF[market].date}-${FIXTURE_REVISION}-${RULE_VERSION}`;
}

function marketStatus(
	run: FixtureRun,
	series: FixtureSeries[],
	previousSession: string | undefined
): MarketStatus {
	const status: MarketStatus = {
		market: run.market,
		session: run.session,
		asOf: run.asOf,
		timezone: series[0]?.instrument.timezone ?? 'UTC',
		monitored: series.length,
		succeeded: 0,
		stale: 0,
		bullish: 0,
		bearish: 0,
		unchanged: 0,
		pages: run.pageCount
	};

	for (const { bars } of series) {
		const current = bars.find((bar) => bar.session === run.session && bar.availableAt <= run.asOf);
		if (!current) {
			status.stale++;
			continue;
		}
		status.succeeded++;
		const previous = bars.find(
			(bar) => bar.session === previousSession && bar.availableAt <= run.asOf
		);
		if (!previous || previous.basis !== current.basis) continue;
		if (current.close > previous.close) status.bullish++;
		else if (current.close < previous.close) status.bearish++;
		else status.unchanged++;
	}
	return status;
}

function decodeSignal(row: SignalRecord): SignalRow {
	return {
		...(JSON.parse(row.signal_json) as Signal),
		instrument: JSON.parse(row.instrument_json) as Instrument
	};
}

function signalFilters(params: URLSearchParams): SignalFilters {
	const direction = params.get('direction');
	const rawScore = Number(params.get('minScore') ?? 0);
	const from = params.get('from') ?? '';
	const to = params.get('to') ?? '';
	return {
		market: marketFilter(params.get('market')),
		direction: direction === 'bullish' || direction === 'bearish' ? direction : 'all',
		minScore: Number.isFinite(rawScore) ? Math.min(100, Math.max(0, Math.trunc(rawScore))) : 0,
		sort: params.get('sort') === 'score' ? 'score' : 'newest',
		from: isSessionDate(from) ? from : '',
		to: isSessionDate(to) ? to : '',
		rule: params.get('rule') ?? '',
		strong: params.get('strong') === 'on'
	};
}

const signalFields = 's.data_json AS signal_json, i.data_json AS instrument_json';
const signalJoin = 'FROM signals s JOIN instruments i ON i.id = s.instrument_id';
const signalsQuery = `SELECT ${signalFields} ${signalJoin}`;

export function createWorkbench(db: D1Database, bucket: HistoryBucket) {
	function runById(id: string): Promise<string | null> {
		return db.prepare('SELECT run_json FROM runs WHERE id = ?').bind(id).first<string>('run_json');
	}

	async function scan(market: Market, idempotencyKey?: string): Promise<FixtureRun> {
		const id = scanId(market);
		if (idempotencyKey) {
			await db
				.prepare(
					'INSERT INTO idempotency_keys (key, run_id) VALUES (?, ?) ON CONFLICT (key) DO NOTHING'
				)
				.bind(idempotencyKey, id)
				.run();
			const reserved = await db
				.prepare('SELECT run_id FROM idempotency_keys WHERE key = ?')
				.bind(idempotencyKey)
				.first<string>('run_id');
			if (reserved !== id)
				throw new IdempotencyConflict('Idempotency key is reserved for a different run');
		}

		const existing = await runById(id);
		if (existing) return JSON.parse(existing) as FixtureRun;

		const fixture = await loadFixture(market);
		const session = FIXTURE_CUTOFF[market].date;
		const instruments: Instrument[] = [];
		const manifests: Manifest[] = [];
		const signals: Signal[] = [];

		for (const { instrument, bars } of fixture.series) {
			instruments.push(instrument);
			manifests.push(...(await storeHistory(bucket, instrument, bars, FIXTURE_REVISION)));
			signals.push(...replay(instrument, bars, fixture.calendar, fixture.asOf));
		}

		const run: FixtureRun = {
			id,
			mode: 'fixture',
			market,
			status: 'complete',
			session,
			asOf: fixture.asOf,
			evaluatedAt: fixture.evaluatedAt,
			revision: FIXTURE_REVISION,
			ruleVersion: RULE_VERSION,
			signalCount: signals.length,
			pageCount: fixture.pageCount,
			sessionCount: fixture.sessionCount
		};
		const previous = fixture.calendar.findLast((day) => day.date < session);
		const status = marketStatus(run, fixture.series, previous?.date);
		const evaluation = executeOutcomeJob(
			{
				id: `${id}-outcome`,
				asOf: run.evaluatedAt,
				historyRevision: run.revision
			},
			signals,
			fixture.series,
			fixture.calendar
		);
		const writes = [
			...instruments.map((instrument) =>
				db
					.prepare(
						`
				INSERT INTO instruments (id, market, symbol, data_json) VALUES (?, ?, ?, ?)
				ON CONFLICT (id) DO NOTHING
			`
					)
					.bind(instrument.id, market, instrument.symbol, JSON.stringify(instrument))
			),
			...manifests.map((manifest) =>
				db
					.prepare(
						`
				INSERT INTO manifests (instrument_id, year, revision, object_key, sha256)
				VALUES (?, ?, ?, ?, ?) ON CONFLICT (instrument_id, year, revision) DO NOTHING
			`
					)
					.bind(
						manifest.instrument_id,
						manifest.year,
						manifest.revision,
						manifest.object_key,
						manifest.sha256
					)
			),
			db
				.prepare(
					`
				INSERT INTO runs (id, market, revision, rule_version, session, status_json, run_json)
				VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
			`
				)
				.bind(
					id,
					market,
					run.revision,
					run.ruleVersion,
					run.session,
					JSON.stringify(status),
					JSON.stringify(run)
				),
			...signals.map((signal) =>
				db
					.prepare(
						`
				INSERT INTO signals (id, run_id, instrument_id, session, direction, rule_version, revision, score, strong, data_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
			`
					)
					.bind(
						signal.id,
						id,
						signal.instrumentId,
						signal.session,
						signal.direction,
						signal.ruleVersion,
						signal.revision,
						signal.score,
						Number(signal.strong),
						JSON.stringify(signal)
					)
			),
			...evaluation.records.map(({ signalId, revision, outcome }) =>
				db
					.prepare(
						`
				INSERT INTO outcomes (signal_id, horizon, revision, data_json) VALUES (?, ?, ?, ?)
				ON CONFLICT (signal_id, horizon, revision) DO NOTHING
			`
					)
					.bind(signalId, outcome.horizon, revision, JSON.stringify(outcome))
			),
			...[
				{ jobId: `${id}-scan`, kind: 'scan' },
				{ jobId: evaluation.job.id, kind: 'outcome' }
			].map(({ jobId, kind }) =>
				db
					.prepare(
						`
				INSERT INTO jobs (id, run_id, kind, status) VALUES (?, ?, ?, 'complete') ON CONFLICT (id) DO NOTHING
			`
					)
					.bind(jobId, id, kind)
			),
			db
				.prepare(
					`
				INSERT INTO backtests (id, result_json) VALUES (?, ?) ON CONFLICT (id) DO NOTHING
			`
				)
				.bind(
					id,
					JSON.stringify({
						...run,
						period: { from: fixture.calendar[0]?.date ?? null, to: session },
						universe: instruments.map(({ id }) => id),
						...evaluation.backtest
					})
				)
		];
		await db.batch(writes);
		return run;
	}

	async function prepare(): Promise<void> {
		await Promise.all(markets.map((market) => scan(market)));
	}

	async function dashboard(market: MarketFilter): Promise<DashboardData> {
		await prepare();
		const marketRuns = market === 'all' ? markets.map(scanId) : [scanId(market)];
		const parameters = marketRuns.map(() => '?').join(', ');
		const rows = await db
			.prepare(
				`
			SELECT status_json FROM runs WHERE id IN (${parameters}) ORDER BY market DESC
		`
			)
			.bind(...marketRuns)
			.all<{ status_json: string }>();
		const { results } = await db
			.prepare(
				`
			SELECT ${signalFields}, sum(s.strong) OVER () AS strong_count
			${signalJoin}
			JOIN (
				SELECT id, row_number() OVER (PARTITION BY instrument_id ORDER BY session DESC, json_extract(data_json, '$.asOf') DESC, score DESC, id) AS rank
				FROM signals WHERE run_id IN (${parameters})
			) latest ON latest.id = s.id AND latest.rank = 1
			ORDER BY s.score DESC, s.session DESC, s.id
			LIMIT 12
		`
			)
			.bind(...marketRuns)
			.all<SignalRecord & { strong_count: number }>();

		return {
			market,
			strongCount: results[0]?.strong_count ?? 0,
			markets: rows.results.map((row) => JSON.parse(row.status_json) as MarketStatus),
			signals: results.map(decodeSignal),
			runId: marketRuns[0] ?? null
		};
	}

	async function signalList(params: URLSearchParams): Promise<SignalListData> {
		const offset = cursorOffset(params.get('cursor'));
		const filters = signalFilters(params);
		await prepare();
		const marketRuns = filters.market === 'all' ? markets.map(scanId) : [scanId(filters.market)];
		const conditions = [`s.run_id IN (${marketRuns.map(() => '?').join(', ')})`];
		const bindings: (string | number)[] = [...marketRuns];
		if (filters.direction !== 'all') {
			conditions.push('s.direction = ?');
			bindings.push(filters.direction);
		}
		if (filters.minScore > 0) {
			conditions.push('s.score >= ?');
			bindings.push(filters.minScore);
		}
		if (filters.from) {
			conditions.push('s.session >= ?');
			bindings.push(filters.from);
		}
		if (filters.to) {
			conditions.push('s.session <= ?');
			bindings.push(filters.to);
		}
		if (filters.rule) {
			conditions.push('s.rule_version = ?');
			bindings.push(filters.rule);
		}
		if (filters.strong) conditions.push('s.strong = 1');
		const order =
			filters.sort === 'score' ? 's.score DESC, s.session DESC' : 's.session DESC, s.score DESC';
		const { results } = await db
			.prepare(
				`
			${signalsQuery} WHERE ${conditions.join(' AND ')}
			ORDER BY ${order}, s.id LIMIT ? OFFSET ?
		`
			)
			.bind(...bindings, pageLimit + 1, offset)
			.all<SignalRecord>();

		return {
			signals: results.slice(0, pageLimit).map(decodeSignal),
			filters,
			nextCursor: results.length > pageLimit ? nextCursor(offset + pageLimit) : null
		};
	}

	async function history(instrumentId: string, revision: string): Promise<Bar[]> {
		const { results } = await db
			.prepare(
				`
			SELECT instrument_id, year, revision, object_key, sha256 FROM manifests
			WHERE instrument_id = ? AND revision = ? ORDER BY year
		`
			)
			.bind(instrumentId, revision)
			.all<Manifest>();
		return readHistory(bucket, results);
	}

	async function signal(id: string): Promise<SignalDetailData | null> {
		await prepare();
		const row = await db
			.prepare(
				`
				SELECT ${signalFields}, r.revision AS history_revision ${signalJoin}
				JOIN runs r ON r.id = s.run_id
				WHERE s.id = ?
			`
			)
			.bind(id)
			.first<SignalRecord & { history_revision: string }>();
		if (!row) return null;
		const data = decodeSignal(row);
		const [bars, { results }] = await Promise.all([
			history(data.instrumentId, row.history_revision),
			db
				.prepare(
					'SELECT data_json FROM outcomes WHERE signal_id = ? AND revision = ? ORDER BY horizon'
				)
				.bind(id, row.history_revision)
				.all<{ data_json: string }>()
		]);
		const sessions = fixtureCalendar(data.instrument.market, true);
		const outcomes = results.map(({ data_json }) => JSON.parse(data_json) as Outcome);
		return {
			signal: data,
			daily: chartSeries(bars, sessions, data.asOf, 'day'),
			weekly: chartSeries(bars, sessions, data.asOf, 'week'),
			monthly: chartSeries(bars, sessions, data.asOf, 'month'),
			outcomes,
			outcomeSummary: summarizeOutcomes(outcomes)
		};
	}

	async function instrumentList(params: URLSearchParams) {
		const offset = cursorOffset(params.get('cursor'));
		await prepare();
		const market = marketFilter(params.get('market'));
		const query = (params.get('query') ?? '').trim().toLowerCase();
		const { results } = await db
			.prepare(
				`
			SELECT data_json AS instrument_json FROM instruments
			WHERE (? = 'all' OR market = ?) AND (
				instr(lower(symbol), ?) > 0 OR instr(lower(json_extract(data_json, '$.name')), ?) > 0
			)
			ORDER BY market, symbol, id LIMIT ? OFFSET ?
		`
			)
			.bind(market, market, query, query, pageLimit + 1, offset)
			.all<InstrumentRow>();

		return {
			instruments: results
				.slice(0, pageLimit)
				.map((row) => JSON.parse(row.instrument_json) as Instrument),
			nextCursor: results.length > pageLimit ? nextCursor(offset + pageLimit) : null
		};
	}

	async function instrumentBars(
		id: string,
		from: string,
		to: string,
		timeframe: 'day' | 'week' | 'month'
	) {
		await prepare();
		const row = await db
			.prepare('SELECT data_json AS instrument_json FROM instruments WHERE id = ?')
			.bind(id)
			.first<InstrumentRow>();
		if (!row) return null;
		const instrument = JSON.parse(row.instrument_json) as Instrument;
		const bars = await history(id, FIXTURE_REVISION);
		const evaluation = FIXTURE_EVALUATION[instrument.market];
		const runJson = await runById(scanId(instrument.market));
		const asOf = runJson ? (JSON.parse(runJson) as FixtureRun).evaluatedAt : evaluation.closesAt;
		return {
			instrument,
			asOf,
			timeframe,
			bars: chartSeries(
				bars,
				fixtureCalendar(instrument.market, timeframe === 'month'),
				asOf,
				timeframe
			).filter((point) => (!from || point.session >= from) && (!to || point.session <= to))
		};
	}

	async function runs() {
		const { results } = await db
			.prepare('SELECT run_json FROM runs ORDER BY session DESC, market DESC')
			.all<{ run_json: string }>();
		return results.map(({ run_json }) => JSON.parse(run_json) as FixtureRun);
	}

	async function backtest(id: string): Promise<object | null> {
		await prepare();
		const row = await db
			.prepare('SELECT result_json FROM backtests WHERE id = ?')
			.bind(id)
			.first<string>('result_json');
		return row ? (JSON.parse(row) as object) : null;
	}

	return { scan, dashboard, signalList, signal, instrumentList, instrumentBars, runs, backtest };
}

export type Workbench = ReturnType<typeof createWorkbench>;
