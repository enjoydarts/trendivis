import type {
	Bar,
	Outcome,
	OutcomeSummary,
	Session,
	Signal,
	SignalEvent
} from '../../contracts/src/index.ts';
import { orderedSessions, priceDiscontinuity } from './history.ts';
import { evaluateOutcomes, summarizeOutcomes } from './outcomes.ts';

const horizons = [1, 5, 20, 60] as const;
type Horizon = (typeof horizons)[number];
type EntryBlock = 'halted' | 'limit_locked' | 'no_trade';
type Status = Outcome['status'] | 'unfilled';
type Reason =
	| EntryBlock
	| 'awaiting_calendar'
	| 'awaiting_publication'
	| 'awaiting_exit_close'
	| 'event_outside_calendar'
	| 'invalid_observation'
	| 'missing_open_time'
	| 'entry_bar_unavailable'
	| 'holding_bar_unavailable'
	| 'exit_not_tradeable'
	| 'delisted'
	| 'price_discontinuity';

type CohortKind = 'trigger' | 'trigger_score' | 'trigger_score_ai';

export interface V03BacktestObservation {
	event: SignalEvent;
	bars: readonly Bar[];
	/** Actual first publication time in UTC for prospective observations. */
	publishedAt?: string;
	researchAvailableAt?: string | null;
	unfillableSessions?: Readonly<Record<string, EntryBlock>>;
	/** First unlisted market-local date. */
	delistedAt?: string;
}

export interface V03BacktestInput {
	asOf: string;
	calendar: readonly Session[];
	benchmark: readonly Bar[];
	observations: readonly V03BacktestObservation[];
	costBps?: number;
	slippageBps?: number;
	scoreThreshold?: number;
}

export interface V03OutcomeRow extends Omit<Outcome, 'status'> {
	eventId: string;
	instrumentId: string;
	strategyId: string;
	strategyVersion: string;
	engineVersion: string;
	dataRevision: string;
	direction: SignalEvent['direction'];
	eventDate: string;
	observedDate: string;
	observedAt: string;
	score: number | null;
	aiAvailableAtEntry: boolean;
	status: Status;
	reason: Reason | null;
	closeToClosePct: number | null;
	netDirectionalReturnPct: number | null;
	benchmarkExcessPct: number | null;
}

export interface V03HorizonSummary extends OutcomeSummary {
	horizon: Horizon;
	total: number;
	coverage: number | null;
	missing: number;
	censored: number;
	unfilled: number;
	meanCloseToClosePct: number | null;
}

export interface V03BacktestReport {
	asOf: string;
	costBps: number;
	slippageBps: number;
	costModel: 'round_trip_bps';
	scoreThreshold: number;
	rows: V03OutcomeRow[];
	horizons: V03HorizonSummary[];
	cohorts: {
		kind: CohortKind;
		observationCount: number;
		baselineObservationCount: number;
		horizons: V03HorizonSummary[];
	}[];
	limitations: readonly string[];
}

interface MarketDay extends Session {
	close: string;
	open: string | null;
}

function instant(value: string | undefined | null): string | null {
	const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(
		value ?? ''
	);
	if (!parts) return null;
	const [, time, fraction = ''] = parts;
	const parsed = Date.parse(`${time}Z`);
	return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(time)
		? `${time}.${fraction.padEnd(6, '0')}Z`
		: null;
}

function marketDays(calendar: readonly Session[]): MarketDay[] {
	return orderedSessions(calendar).map((day, index, sorted) => {
		const close = instant(day.closesAt);
		const open = instant(day.opensAt);
		if (
			!close ||
			!/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
			day.date === sorted[index - 1]?.date ||
			(day.opensAt !== undefined && (!open || open >= close))
		) {
			throw new Error('Invalid market calendar for outcome evaluation');
		}
		return { ...day, close, open };
	});
}

function validBar(bar: Bar): boolean {
	return (
		[bar.open, bar.low, bar.high, bar.close].every(
			(value) => Number.isFinite(value) && value > 0
		) &&
		bar.low <= Math.min(bar.open, bar.close) &&
		bar.high >= Math.max(bar.open, bar.close) &&
		(bar.volume === null || (Number.isFinite(bar.volume) && bar.volume >= 0))
	);
}

function visibleHistory(
	bars: readonly Bar[],
	calendar: ReadonlyMap<string, MarketDay>,
	asOf: string
): Map<string, Bar> {
	const selected = new Map<string, { bar: Bar; available: string }>();
	for (const bar of bars) {
		const session = calendar.get(bar.session);
		const available = instant(bar.availableAt);
		if (!session || session.close > asOf || available === null || available > asOf) continue;
		const prior = selected.get(bar.session);
		if (
			!prior ||
			available > prior.available ||
			(available === prior.available && bar.revision > prior.bar.revision)
		) {
			selected.set(bar.session, { bar, available });
		}
	}
	return new Map([...selected].flatMap(([date, { bar }]) => (validBar(bar) ? [[date, bar]] : [])));
}

function closeToClose(
	eventBar: Bar | undefined,
	days: readonly MarketDay[],
	bars: ReadonlyMap<string, Bar>
): number | null {
	if (!eventBar || !days.length) return null;
	let previous = eventBar;
	for (const day of days) {
		const bar = bars.get(day.date);
		if (!bar || priceDiscontinuity(previous, bar)) return null;
		previous = bar;
	}
	return ((previous.close - eventBar.close) / eventBar.close) * 100;
}

function summarize(rows: readonly V03OutcomeRow[]): V03HorizonSummary[] {
	return horizons.map((horizon) => {
		const group = rows.filter((row) => row.horizon === horizon);
		const descriptive = group.flatMap(({ closeToClosePct }) =>
			closeToClosePct === null ? [] : [closeToClosePct]
		);
		const performance = summarizeOutcomes(
			group.map((row): Outcome => ({
				...row,
				status: row.status === 'unfilled' ? 'missing' : row.status,
				returnPct: row.netDirectionalReturnPct,
				benchmarkPct:
					row.benchmarkPct === null || row.direction === 'bull'
						? row.benchmarkPct
						: -row.benchmarkPct
			}))
		);
		return {
			horizon,
			...performance,
			total: group.length,
			coverage: group.length ? performance.count / group.length : null,
			missing: group.filter((row) => row.status === 'missing').length,
			censored: group.filter((row) => row.status === 'censored').length,
			unfilled: group.filter((row) => row.status === 'unfilled').length,
			meanCloseToClosePct: descriptive.length
				? descriptive.reduce((sum, value) => sum + value, 0) / descriptive.length
				: null
		};
	});
}

function evaluateObservation(
	observation: V03BacktestObservation,
	observedAt: string,
	calendar: readonly MarketDay[],
	sessions: ReadonlyMap<string, MarketDay>,
	benchmark: readonly Bar[],
	asOf: string,
	roundTripPct: number
): V03OutcomeRow[] {
	const { event } = observation;
	const publishedAt = instant(observation.publishedAt);
	if (observation.publishedAt !== undefined && !publishedAt) {
		throw new Error('Invalid backtest publication timestamp');
	}
	const awaitingPublication = publishedAt !== null && publishedAt > asOf;
	const executableAfter =
		publishedAt !== null && publishedAt > observedAt ? publishedAt : observedAt;
	const eventSession = sessions.get(event.event_date);
	const eventIndex = calendar.findIndex(({ date }) => date === event.event_date);
	const entryIndex = awaitingPublication
		? -1
		: calendar.findIndex(
				(day) =>
					day.date > event.event_date &&
					day.close > executableAfter &&
					(!day.open || day.open > executableAfter)
			);
	const entry = calendar[entryIndex];
	const researchAt = instant(observation.researchAvailableAt);
	const aiAvailableAtEntry = Boolean(
		entry?.open &&
		researchAt &&
		researchAt >= observedAt &&
		researchAt <= asOf &&
		researchAt < entry.open
	);
	const available = entry
		? visibleHistory(observation.bars, sessions, asOf)
		: new Map<string, Bar>();
	const eventBar =
		entry && visibleHistory(observation.bars, sessions, observedAt).get(event.event_date);
	const entryBar = entry && available.get(entry.date);
	const blockedAtEntry =
		entry &&
		(observation.unfillableSessions?.[entry.date] ?? (entryBar?.volume === 0 ? 'no_trade' : null));
	const delistedAt = observation.delistedAt;
	const delisted = delistedAt && calendar.find(({ date }) => date >= delistedAt);
	const pastDelisting = delisted && delisted.close <= asOf ? delisted.date : null;

	let baseline: Outcome[] = [];
	if (eventSession && observedAt >= eventSession.close && entry?.open) {
		// The wrapper checks observation, publication, and open times at microsecond precision.
		// The legacy evaluator anchors to the session immediately before the chosen open.
		const signal: Signal = {
			id: event.event_id,
			instrumentId: event.instrument_id,
			session: calendar[entryIndex - 1].date,
			asOf: new Date(Date.parse(entry.open) - 1).toISOString(),
			direction: event.direction === 'bull' ? 'bullish' : 'bearish',
			score: event.score ?? 0,
			coverage: 1,
			ruleVersion: event.strategy_version,
			revision: event.data_revision,
			components: [],
			strong: false,
			notify: false
		};
		baseline = evaluateOutcomes(signal, [...available.values()], calendar, asOf, benchmark);
	}

	return horizons.map((horizon, horizonIndex): V03OutcomeRow => {
		const exitIndex = entryIndex + horizon - 1;
		const exit = entry && calendar[exitIndex];
		const row: V03OutcomeRow = {
			eventId: event.event_id,
			instrumentId: event.instrument_id,
			strategyId: event.strategy_id,
			strategyVersion: event.strategy_version,
			engineVersion: event.engine_version,
			dataRevision: event.data_revision,
			direction: event.direction,
			eventDate: event.event_date,
			observedDate: event.observed_date,
			observedAt,
			score: event.score,
			aiAvailableAtEntry,
			horizon,
			status: 'pending',
			reason: null,
			entrySession: entry?.date ?? null,
			exitSession: exit?.date ?? null,
			returnPct: null,
			directionalReturnPct: null,
			closeToClosePct: null,
			netDirectionalReturnPct: null,
			benchmarkPct: null,
			benchmarkExcessPct: null,
			maePct: null,
			mfePct: null
		};
		if (awaitingPublication) return { ...row, reason: 'awaiting_publication' };
		if (!eventSession) return { ...row, status: 'censored', reason: 'event_outside_calendar' };
		if (observedAt < eventSession.close)
			return { ...row, status: 'censored', reason: 'invalid_observation' };
		if (entry && !entry.open) return { ...row, status: 'censored', reason: 'missing_open_time' };
		if (pastDelisting && (!exit || exit.date >= pastDelisting))
			return { ...row, status: 'censored', reason: 'delisted' };
		if (exit && exit.close <= asOf) {
			row.closeToClosePct = closeToClose(
				eventBar,
				calendar.slice(eventIndex + 1, exitIndex + 1),
				available
			);
		}
		if (entry && entry.close <= asOf && (blockedAtEntry || !entryBar)) {
			return { ...row, status: 'unfilled', reason: blockedAtEntry ?? 'entry_bar_unavailable' };
		}
		if (!exit) return { ...row, reason: 'awaiting_calendar' };
		if (exit.close > asOf) return { ...row, reason: 'awaiting_exit_close' };
		if (observation.unfillableSessions?.[exit.date] || available.get(exit.date)?.volume === 0) {
			return { ...row, status: 'censored', reason: 'exit_not_tradeable' };
		}
		const outcome = baseline[horizonIndex];
		const interrupted = calendar.slice(entryIndex + 1, exitIndex).some(({ date }) => {
			const block = observation.unfillableSessions?.[date];
			return block === 'halted' || block === 'no_trade' || available.get(date)?.volume === 0;
		});
		if (outcome.status === 'missing' || interrupted)
			return { ...row, status: 'missing', reason: 'holding_bar_unavailable' };
		if (outcome.status === 'censored')
			return { ...row, status: 'censored', reason: 'price_discontinuity' };
		const net =
			outcome.directionalReturnPct === null ? null : outcome.directionalReturnPct - roundTripPct;
		const benchmarkReturn =
			outcome.benchmarkPct === null || event.direction === 'bull'
				? outcome.benchmarkPct
				: -outcome.benchmarkPct;
		return {
			...row,
			...outcome,
			netDirectionalReturnPct: net,
			benchmarkExcessPct: net !== null && benchmarkReturn !== null ? net - benchmarkReturn : null
		};
	});
}

export function evaluateV03Backtest(input: V03BacktestInput): V03BacktestReport {
	const { costBps = 0, slippageBps = 0, scoreThreshold = 60 } = input;
	const asOf = instant(input.asOf);
	if (
		!asOf ||
		![costBps, slippageBps, scoreThreshold].every(
			(value) => Number.isFinite(value) && value >= 0
		) ||
		scoreThreshold > 100 ||
		costBps + slippageBps > 10_000
	) {
		throw new Error('Invalid backtest cutoff, costs or score threshold');
	}
	const calendar = marketDays(input.calendar);
	const sessions = new Map(calendar.map((day) => [day.date, day]));
	const benchmark = [...visibleHistory(input.benchmark, sessions, asOf).values()];
	const observations = input.observations
		.flatMap((observation) => {
			const { event } = observation;
			const observedAt =
				event.observed_at === undefined
					? sessions.get(event.observed_date)?.close
					: instant(event.observed_at);
			return observedAt && observedAt <= asOf ? [{ observation, observedAt }] : [];
		})
		.sort(({ observation: a }, { observation: b }) =>
			a.event.event_id < b.event.event_id ? -1 : Number(a.event.event_id > b.event.event_id)
		);
	if (
		observations.some(
			({ observation }, index) =>
				observation.event.event_id === observations[index - 1]?.observation.event.event_id
		)
	) {
		throw new Error('Duplicate event ID in backtest input');
	}
	const rows = observations.flatMap(({ observation, observedAt }) =>
		evaluateObservation(
			observation,
			observedAt,
			calendar,
			sessions,
			benchmark,
			asOf,
			(costBps + slippageBps) / 100
		)
	);
	const scored = rows.filter(({ score }) => score !== null && score >= scoreThreshold);
	const cohortRows: [CohortKind, V03OutcomeRow[]][] = [
		['trigger', rows],
		['trigger_score', scored],
		['trigger_score_ai', scored.filter(({ aiAvailableAtEntry }) => aiAvailableAtEntry)]
	];
	return {
		asOf: input.asOf,
		costBps,
		slippageBps,
		costModel: 'round_trip_bps',
		scoreThreshold,
		rows,
		horizons: summarize(rows),
		cohorts: cohortRows.map(([kind, subset]) => ({
			kind,
			observationCount: subset.length / horizons.length,
			baselineObservationCount: rows.length / horizons.length,
			horizons: summarize(subset)
		})),
		limitations: [
			'Hypothetical research outcomes. Bearish values measure directional price moves before borrow costs.',
			'Cohorts share the same observation universe and calendar. Their different inclusion rates affect comparisons.',
			'Coverage depends on the supplied point-in-time universe and available delisting records.'
		]
	};
}
