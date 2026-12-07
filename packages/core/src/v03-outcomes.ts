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

export const V03_HOLDOUT_VERSION = 'chronological-holdout-v1';

export interface V03HoldoutSettings {
	firstSession: string;
	validationFrom: string;
	testFrom: string;
	lastSession: string;
	embargoSessions: number;
}

interface V03HoldoutCohort {
	kind: 'trigger' | 'trigger_score';
	observationCount: number;
	horizons: (V03HorizonSummary & { decisionCount: number; purged: number })[];
}

interface V03HoldoutFold {
	kind: 'train' | 'validation' | 'test';
	fromSession: string;
	toSession: string;
	labelAsOf: string;
	observationCount: number;
	cohorts: V03HoldoutCohort[];
}

interface V03HoldoutEmbargo {
	before: 'validation' | 'test';
	fromSession: string;
	toSession: string;
	observationCount: number;
}

export interface V03HoldoutReport {
	version: typeof V03_HOLDOUT_VERSION;
	settings: V03HoldoutSettings;
	asOf: string;
	costBps: number;
	slippageBps: number;
	scoreThreshold: number;
	folds: V03HoldoutFold[];
	embargoes: V03HoldoutEmbargo[];
}

export interface V03ProspectiveOutcome {
	sessions: Horizon;
	status: 'completed' | 'unfilled' | 'missing' | 'censored';
	directionalReturnPct: number | null;
	benchmarkExcessPct: number | null;
	closeToClosePct: number | null;
	mfePct: number | null;
	maePct: number | null;
}

export interface V03ProspectiveEvent {
	eventId: string;
	score: number | null;
	offlineMockReviewSupport?: boolean;
	outcomes: readonly V03ProspectiveOutcome[];
}

export interface V03ProspectiveHorizon {
	sessions: Horizon;
	completed: number;
	pending: number;
	unfilled: number;
	missing: number;
	censored: number;
	benchmarkCount: number;
	closeToCloseCount: number;
	coverage: number | null;
	meanNetPct: number | null;
	medianNetPct: number | null;
	p25NetPct: number | null;
	p75NetPct: number | null;
	positiveRate: number | null;
	meanNetBenchmarkExcessPct: number | null;
	meanMfePct: number | null;
	meanMaePct: number | null;
	meanCloseToClosePct: number | null;
}

export interface V03ProspectiveCohort {
	kind: CohortKind;
	eventCount: number;
	horizons: V03ProspectiveHorizon[];
}

export const V03_PROSPECTIVE_HOLDOUT_VERSION = 'prospective-witnessed-holdout-v1';

type V03ProspectiveHoldoutOutcome = V03ProspectiveOutcome & {
	entryDate: string | null;
	exitDate: string | null;
	dueAt: string;
	evaluatedAt: string;
	witnessedAt: string | null;
};

export interface V03ProspectiveHoldoutEvent {
	eventId: string;
	score: number | null;
	eventDate: string;
	observedAt: string | null;
	firstPublishedAt: string;
	publicationWitnessedAt: string | null;
	reviewWitnessedAt: string | null;
	outcomes: readonly V03ProspectiveHoldoutOutcome[];
}

export interface V03ProspectiveHoldoutInput extends OutcomeSettings {
	calendar: readonly Session[];
	asOf: string;
	decisionBefore: string;
	events: readonly V03ProspectiveHoldoutEvent[];
}

interface V03ProspectiveHoldoutEvidence {
	sourceEvents: number;
	verified: number;
	unverifiedPublication: number;
	unverifiedEntry: number;
	outsideWindow: number;
}

interface V03ProspectiveHoldoutCohort extends Omit<V03ProspectiveCohort, 'horizons'> {
	horizons: (V03ProspectiveHorizon & {
		decisionCount: number;
		purged: number;
		unverified: number;
	})[];
}

export interface V03ProspectiveHoldoutReport extends OutcomeSettings {
	version: typeof V03_PROSPECTIVE_HOLDOUT_VERSION;
	settings: V03HoldoutSettings;
	asOf: string;
	decisionBefore: string;
	evidence: V03ProspectiveHoldoutEvidence;
	folds: (Omit<V03HoldoutFold, 'cohorts'> & { cohorts: V03ProspectiveHoldoutCohort[] })[];
	embargoes: V03HoldoutEmbargo[];
}

export const V03_PROSPECTIVE_WALK_FORWARD_VERSION = 'prospective-witnessed-walk-forward-v1';
const walkForwardTrainingSessions = 120;
const walkForwardEmbargoSessions = 2;
const walkForwardSessions = 20;

interface V03ProspectiveWalkForwardWindow {
	kind: 'validation' | 'terminal';
	index: number;
	trainingFrom: string;
	trainingThrough: string;
	embargoFrom: string;
	forwardFrom: string;
	forwardThrough: string;
	trainingLabelsAsOf: string;
}

export interface V03ProspectiveWalkForwardPlan {
	version: typeof V03_PROSPECTIVE_WALK_FORWARD_VERSION;
	firstSession: string;
	lastSession: string;
	asOf: string;
	decisionBefore: string;
	trainingSessions: typeof walkForwardTrainingSessions;
	embargoSessions: typeof walkForwardEmbargoSessions;
	forwardSessions: typeof walkForwardSessions;
	unusedLeadingSessions: number;
	windows: V03ProspectiveWalkForwardWindow[];
}

export interface V03ProspectiveWalkForwardReport {
	plan: V03ProspectiveWalkForwardPlan;
	evidence: V03ProspectiveHoldoutEvidence;
	folds: {
		window: V03ProspectiveWalkForwardWindow;
		training: V03ProspectiveHoldoutCohort[];
		forward: V03ProspectiveHoldoutCohort[];
	}[];
	validation: V03ProspectiveHoldoutCohort[];
}

interface OutcomeSettings {
	scoreThreshold: number;
	costBps: number;
	slippageBps: number;
}

interface MarketDay extends Session {
	close: string;
	open: string | null;
}

function validSettings({ costBps, slippageBps, scoreThreshold }: OutcomeSettings) {
	return (
		[costBps, slippageBps, scoreThreshold].every((value) => Number.isFinite(value) && value >= 0) &&
		scoreThreshold <= 100 &&
		costBps + slippageBps <= 10_000
	);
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

function observedInstant(event: SignalEvent, sessions: ReadonlyMap<string, MarketDay>) {
	return event.observed_at === undefined
		? (sessions.get(event.observed_date)?.close ?? null)
		: instant(event.observed_at);
}

function firstEntryIndex(calendar: readonly MarketDay[], eventDate: string, decisionAt: string) {
	return calendar.findIndex(
		(day) => day.date > eventDate && day.close > decisionAt && (!day.open || day.open > decisionAt)
	);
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
		: firstEntryIndex(calendar, event.event_date, executableAfter);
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
	if (!asOf || !validSettings({ costBps, slippageBps, scoreThreshold })) {
		throw new Error('Invalid backtest cutoff, costs or score threshold');
	}
	const calendar = marketDays(input.calendar);
	const sessions = new Map(calendar.map((day) => [day.date, day]));
	const benchmark = [...visibleHistory(input.benchmark, sessions, asOf).values()];
	const observations = input.observations
		.flatMap((observation) => {
			const { event } = observation;
			const observedAt = observedInstant(event, sessions);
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

function instantBefore(at: string): string {
	const seconds = at.slice(0, 19);
	const microseconds = Number(at.slice(20, 26));
	if (microseconds > 0) return `${seconds}.${String(microseconds - 1).padStart(6, '0')}Z`;
	const previous = new Date(Date.parse(`${seconds}Z`) - 1000).toISOString().slice(0, 19);
	return `${previous}.999999Z`;
}

interface HoldoutDecision {
	observation: V03BacktestObservation;
	observedAt: string;
	decisionAt: string;
}

function chronologicalDecisions(
	observations: readonly V03BacktestObservation[],
	sessions: ReadonlyMap<string, MarketDay>
): HoldoutDecision[] {
	const ids = new Set<string>();
	const decisions = observations.map((observation) => {
		const { event, publishedAt } = observation;
		if (typeof event.event_id !== 'string' || !event.event_id.trim())
			throw new Error('Invalid holdout event ID');
		if (ids.has(event.event_id)) throw new Error('Duplicate event ID in holdout input');
		ids.add(event.event_id);
		const observedAt = observedInstant(event, sessions);
		const publication = instant(publishedAt);
		if (!observedAt) throw new Error('Invalid holdout observation timestamp');
		if (publishedAt !== undefined && !publication)
			throw new Error('Invalid holdout publication timestamp');
		return {
			observation,
			observedAt,
			decisionAt: publication && publication > observedAt ? publication : observedAt
		};
	});
	return decisions.sort(({ observation: { event: left } }, { observation: { event: right } }) =>
		left.event_id < right.event_id ? -1 : Number(left.event_id > right.event_id)
	);
}

function summarizeHoldoutCohort(
	kind: V03HoldoutCohort['kind'],
	rows: readonly V03OutcomeRow[],
	sessions: ReadonlyMap<string, MarketDay>,
	exclusionOpen: string | null
): V03HoldoutCohort {
	const purged = new Map<Horizon, number>();
	const retained = rows.filter(({ exitSession, horizon }) => {
		const exitClose = exitSession ? sessions.get(exitSession)?.close : null;
		if (!exclusionOpen || !exitClose || exitClose < exclusionOpen) return true;
		purged.set(horizon, (purged.get(horizon) ?? 0) + 1);
		return false;
	});
	return {
		kind,
		observationCount: rows.length / horizons.length,
		horizons: summarize(retained).map((summary) => {
			const count = purged.get(summary.horizon) ?? 0;
			return { ...summary, decisionCount: summary.total + count, purged: count };
		})
	};
}

function holdoutSchedule(
	inputCalendar: readonly Session[],
	asOf: string,
	settings: V03HoldoutSettings
) {
	const { firstSession, validationFrom, testFrom, lastSession, embargoSessions } = settings;
	if (!Number.isSafeInteger(embargoSessions) || embargoSessions < 0)
		throw new Error('Invalid holdout embargo');

	const calendar = marketDays(inputCalendar);
	const indexes = new Map(calendar.map(({ date }, index) => [date, index]));
	const first = indexes.get(firstSession) ?? -1;
	const validation = indexes.get(validationFrom) ?? -1;
	const test = indexes.get(testFrom) ?? -1;
	const last = indexes.get(lastSession) ?? -1;
	const excludeValidation = validation - embargoSessions;
	const excludeTest = test - embargoSessions;
	if (
		first < 0 ||
		first >= excludeValidation ||
		validation >= excludeTest ||
		test > last ||
		calendar[last].close > asOf ||
		calendar
			.slice(first, last + 1)
			.some(({ open }, index) => !open || (index > 0 && open <= calendar[first + index - 1].close))
	)
		throw new Error('Invalid holdout sessions, trading opens or embargo');

	const sessions = new Map(calendar.map((day) => [day.date, day]));
	const spans = [
		{
			kind: 'train',
			from: first,
			to: excludeValidation - 1,
			exclusion: calendar[excludeValidation]
		},
		{ kind: 'validation', from: validation, to: excludeTest - 1, exclusion: calendar[excludeTest] },
		{ kind: 'test', from: test, to: last, exclusion: null }
	] as const;
	const embargoes =
		embargoSessions === 0
			? []
			: ([
					{ before: 'validation', from: excludeValidation, until: validation },
					{ before: 'test', from: excludeTest, until: test }
				] as const);
	return {
		calendar,
		sessions,
		indexes,
		first,
		last,
		spans,
		embargoes,
		settings: { firstSession, validationFrom, testFrom, lastSession, embargoSessions }
	};
}

function holdoutEmbargoes(
	schedule: ReturnType<typeof holdoutSchedule>,
	decisions: readonly { decisionAt: string }[]
): V03HoldoutEmbargo[] {
	return schedule.embargoes.map(({ before, from, until }) => ({
		before,
		fromSession: schedule.calendar[from].date,
		toSession: schedule.calendar[until - 1].date,
		observationCount: decisions.filter(
			({ decisionAt }) =>
				decisionAt >= schedule.calendar[from].open! && decisionAt < schedule.calendar[until].open!
		).length
	}));
}

export function evaluateV03Holdout(
	input: V03BacktestInput,
	settings: V03HoldoutSettings
): V03HoldoutReport {
	const { costBps = 0, slippageBps = 0, scoreThreshold = 60 } = input;
	const asOf = instant(input.asOf);
	if (!asOf || !validSettings({ costBps, slippageBps, scoreThreshold }))
		throw new Error('Invalid holdout cutoff, costs or score threshold');

	const schedule = holdoutSchedule(input.calendar, asOf, settings);
	const { calendar, sessions, last, spans } = schedule;
	const decisions = chronologicalDecisions(input.observations, sessions);
	const folds: V03HoldoutFold[] = spans.map(({ kind, from, to, exclusion }) => {
		const exclusionOpen = exclusion?.open ?? null;
		const cutoff = exclusionOpen ? instantBefore(exclusionOpen) : asOf;
		const group = decisions.filter(
			({ decisionAt }) =>
				decisionAt >= calendar[from].open! &&
				(exclusionOpen ? decisionAt < exclusionOpen : decisionAt <= calendar[last].close)
		);
		const benchmark = [...visibleHistory(input.benchmark, sessions, cutoff).values()];
		const rows = group.flatMap(({ observation, observedAt }) =>
			evaluateObservation(
				observation,
				observedAt,
				calendar,
				sessions,
				benchmark,
				cutoff,
				(costBps + slippageBps) / 100
			)
		);
		const scored = rows.filter(({ score }) => score !== null && score >= scoreThreshold);
		return {
			kind,
			fromSession: calendar[from].date,
			toSession: calendar[to].date,
			labelAsOf: exclusionOpen ? cutoff : input.asOf,
			observationCount: group.length,
			cohorts: [
				summarizeHoldoutCohort('trigger', rows, sessions, exclusionOpen),
				summarizeHoldoutCohort('trigger_score', scored, sessions, exclusionOpen)
			]
		};
	});
	return {
		version: V03_HOLDOUT_VERSION,
		settings: schedule.settings,
		asOf: input.asOf,
		costBps,
		slippageBps,
		scoreThreshold,
		folds,
		embargoes: holdoutEmbargoes(schedule, decisions)
	};
}

function validateProspectiveEvents(events: readonly V03ProspectiveEvent[]) {
	const eventIds = new Set<string>();
	for (const { eventId, score, offlineMockReviewSupport, outcomes } of events) {
		if (
			typeof eventId !== 'string' ||
			!eventId.trim() ||
			(score !== null && (!Number.isFinite(score) || score < 0 || score > 100)) ||
			(offlineMockReviewSupport !== undefined && typeof offlineMockReviewSupport !== 'boolean')
		) {
			throw new Error('Invalid prospective event identity or score');
		}
		if (eventIds.has(eventId)) throw new Error('Duplicate prospective event ID');
		eventIds.add(eventId);
		const settledHorizons = new Set<Horizon>();
		for (const outcome of outcomes) {
			const {
				sessions,
				status,
				directionalReturnPct,
				benchmarkExcessPct,
				closeToClosePct,
				mfePct,
				maePct
			} = outcome;
			const tradeMetrics = [directionalReturnPct, benchmarkExcessPct, mfePct, maePct];
			if (
				!horizons.includes(sessions) ||
				!['completed', 'unfilled', 'missing', 'censored'].includes(status) ||
				[...tradeMetrics, closeToClosePct].some(
					(value) => value !== null && !Number.isFinite(value)
				) ||
				(status === 'completed'
					? directionalReturnPct === null
					: tradeMetrics.some((value) => value !== null))
			) {
				throw new Error('Invalid prospective settled outcome');
			}
			if (settledHorizons.has(sessions)) throw new Error('Duplicate prospective outcome horizon');
			settledHorizons.add(sessions);
		}
	}
}

function mean(values: readonly number[]): number | null {
	return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function summarizeProspectiveHorizon(
	sessions: Horizon,
	group: readonly V03ProspectiveOutcome[],
	included: number,
	roundTripPct: number
): V03ProspectiveHorizon {
	const complete = group.filter(
		(row): row is V03ProspectiveOutcome & { directionalReturnPct: number } =>
			row.status === 'completed'
	);
	const performance = summarizeOutcomes(
		complete.map((row): Outcome => ({
			horizon: sessions,
			status: 'complete',
			entrySession: null,
			exitSession: null,
			returnPct: row.directionalReturnPct - roundTripPct,
			directionalReturnPct: row.directionalReturnPct,
			maePct: row.maePct,
			mfePct: row.mfePct,
			benchmarkPct: null
		}))
	);
	const benchmarkExcess = complete.flatMap(({ benchmarkExcessPct }) =>
		benchmarkExcessPct === null ? [] : [benchmarkExcessPct - roundTripPct]
	);
	const descriptive = group.flatMap(({ closeToClosePct }) =>
		closeToClosePct === null ? [] : [closeToClosePct]
	);
	const summary = {
		sessions,
		completed: performance.count,
		pending: included - group.length,
		unfilled: group.filter(({ status }) => status === 'unfilled').length,
		missing: group.filter(({ status }) => status === 'missing').length,
		censored: group.filter(({ status }) => status === 'censored').length,
		benchmarkCount: benchmarkExcess.length,
		closeToCloseCount: descriptive.length,
		coverage: included ? performance.count / included : null,
		meanNetPct: performance.meanPct,
		medianNetPct: performance.medianPct,
		p25NetPct: performance.p25Pct,
		p75NetPct: performance.p75Pct,
		positiveRate: performance.directionalAccuracy,
		meanNetBenchmarkExcessPct: mean(benchmarkExcess),
		meanMfePct: performance.meanMfePct,
		meanMaePct: performance.meanMaePct,
		meanCloseToClosePct: mean(descriptive)
	};
	if (Object.values(summary).some((value) => value !== null && !Number.isFinite(value))) {
		throw new Error('Invalid prospective outcome aggregate');
	}
	return summary;
}

function summarizeProspectiveHorizons(
	events: readonly V03ProspectiveEvent[],
	roundTripPct: number
): V03ProspectiveHorizon[] {
	return horizons.map((sessions) =>
		summarizeProspectiveHorizon(
			sessions,
			events.flatMap(({ outcomes }) => outcomes.filter((row) => row.sessions === sessions)),
			events.length,
			roundTripPct
		)
	);
}

export function summarizeV03ProspectiveCohorts(
	events: readonly V03ProspectiveEvent[],
	settings: OutcomeSettings
): V03ProspectiveCohort[] {
	if (!validSettings(settings)) throw new Error('Invalid prospective costs or score threshold');
	validateProspectiveEvents(events);
	const baseline = events.toSorted((a, b) =>
		a.eventId < b.eventId ? -1 : Number(a.eventId > b.eventId)
	);
	const scored = baseline.filter(({ score }) => score !== null && score >= settings.scoreThreshold);
	const reviewed = scored.filter(
		({ offlineMockReviewSupport }) => offlineMockReviewSupport === true
	);
	const roundTripPct = (settings.costBps + settings.slippageBps) / 100;
	return [
		{
			kind: 'trigger',
			eventCount: baseline.length,
			horizons: summarizeProspectiveHorizons(baseline, roundTripPct)
		},
		{
			kind: 'trigger_score',
			eventCount: scored.length,
			horizons: summarizeProspectiveHorizons(scored, roundTripPct)
		},
		{
			kind: 'trigger_score_ai',
			eventCount: reviewed.length,
			horizons: summarizeProspectiveHorizons(reviewed, roundTripPct)
		}
	];
}

interface ProspectiveHoldoutDecision {
	decisionAt: string;
	score: number | null;
	reviewAt: string | null;
	horizons: {
		exitClose: string | null;
		row?: V03ProspectiveHoldoutOutcome;
		dueAt?: string;
		evaluatedAt?: string;
		witnessedAt?: string | null;
	}[];
}

function verifiedProspectiveDecisions(
	input: V03ProspectiveHoldoutInput,
	schedule: Pick<ReturnType<typeof holdoutSchedule>, 'calendar' | 'sessions' | 'indexes' | 'first'>,
	asOf: string,
	decisionBefore: string,
	evidence: V03ProspectiveHoldoutEvidence
): ProspectiveHoldoutDecision[] {
	const { calendar, sessions, indexes, first } = schedule;
	validateProspectiveEvents(input.events);
	const decisions: ProspectiveHoldoutDecision[] = [];
	const events = input.events.toSorted((left, right) =>
		left.eventId < right.eventId ? -1 : Number(left.eventId > right.eventId)
	);
	for (const event of events) {
		const observedAt = instant(event.observedAt);
		const publishedAt = instant(event.firstPublishedAt);
		const publication = instant(event.publicationWitnessedAt);
		const knownAt =
			observedAt && publishedAt ? (observedAt > publishedAt ? observedAt : publishedAt) : null;
		const entryIndex =
			knownAt && sessions.has(event.eventDate)
				? firstEntryIndex(calendar, event.eventDate, knownAt)
				: -1;
		const entry = calendar[entryIndex];
		const outcomes = horizons.map((horizon) => {
			const close = entry?.open ? calendar[entryIndex + horizon - 1] : undefined;
			const row = event.outcomes.find(({ sessions }) => sessions === horizon);
			if (!row) return { exitClose: close?.close ?? null };
			const dueAt = instant(row.dueAt);
			const evaluatedAt = instant(row.evaluatedAt);
			const witnessedAt = instant(row.witnessedAt);
			const recordedEntryIndex = row.entryDate === null ? undefined : indexes.get(row.entryDate);
			const recordedEntry =
				recordedEntryIndex === undefined ? undefined : calendar[recordedEntryIndex];
			const recordedExit =
				recordedEntryIndex === undefined ? undefined : calendar[recordedEntryIndex + horizon - 1];
			if (
				!recordedEntry?.open ||
				!recordedExit ||
				recordedExit.date !== row.exitDate ||
				(entry?.open && entryIndex !== recordedEntryIndex) ||
				!dueAt ||
				dueAt < recordedExit.close ||
				!evaluatedAt ||
				dueAt > evaluatedAt ||
				(row.witnessedAt !== null && (!witnessedAt || witnessedAt < evaluatedAt))
			)
				throw new Error('Invalid prospective holdout outcome schedule or availability');
			return { exitClose: close?.close ?? null, row, dueAt, evaluatedAt, witnessedAt };
		});
		if (
			!observedAt ||
			!publishedAt ||
			!knownAt ||
			!publication ||
			publication < publishedAt ||
			publication > asOf
		) {
			evidence.unverifiedPublication++;
			continue;
		}
		if (!entry?.open || publication >= entry.open) {
			evidence.unverifiedEntry++;
			continue;
		}
		const decisionAt = publication > knownAt ? publication : knownAt;
		if (decisionAt < calendar[first].open! || decisionAt >= decisionBefore || decisionAt > asOf) {
			evidence.outsideWindow++;
			continue;
		}
		const review = instant(event.reviewWitnessedAt);
		decisions.push({
			decisionAt,
			score: event.score,
			reviewAt: review && review >= observedAt && review < entry.open ? review : null,
			horizons: outcomes
		});
		evidence.verified++;
	}
	return decisions;
}

function summarizeProspectiveHoldoutCohort(
	kind: CohortKind,
	group: readonly ProspectiveHoldoutDecision[],
	exclusionOpen: string | null,
	cutoff: string,
	roundTripPct: number
): V03ProspectiveHoldoutCohort {
	return {
		kind,
		eventCount: group.length,
		horizons: horizons.map((horizon, index) => {
			const settled: V03ProspectiveOutcome[] = [];
			let purged = 0;
			let unverified = 0;
			for (const decision of group) {
				const { exitClose, row, dueAt, evaluatedAt, witnessedAt } = decision.horizons[index];
				if (exclusionOpen && exitClose && exitClose >= exclusionOpen) {
					purged++;
				} else if (
					row &&
					exitClose &&
					dueAt &&
					dueAt <= cutoff &&
					evaluatedAt &&
					evaluatedAt <= cutoff
				) {
					if (witnessedAt && witnessedAt <= cutoff) settled.push(row);
					else unverified++;
				}
			}
			return {
				...summarizeProspectiveHorizon(horizon, settled, group.length - purged, roundTripPct),
				decisionCount: group.length,
				purged,
				unverified
			};
		})
	};
}

function prospectiveCohorts(
	group: readonly ProspectiveHoldoutDecision[],
	scoreThreshold: number,
	exclusionOpen: string | null,
	cutoff: string,
	roundTripPct: number
): V03ProspectiveHoldoutCohort[] {
	const scored = group.filter(({ score }) => score !== null && score >= scoreThreshold);
	const reviewed = scored.filter(({ reviewAt }) => reviewAt && reviewAt <= cutoff);
	return [
		summarizeProspectiveHoldoutCohort('trigger', group, exclusionOpen, cutoff, roundTripPct),
		summarizeProspectiveHoldoutCohort('trigger_score', scored, exclusionOpen, cutoff, roundTripPct),
		summarizeProspectiveHoldoutCohort(
			'trigger_score_ai',
			reviewed,
			exclusionOpen,
			cutoff,
			roundTripPct
		)
	];
}

export function evaluateV03ProspectiveHoldout(
	input: V03ProspectiveHoldoutInput,
	settings: V03HoldoutSettings
): V03ProspectiveHoldoutReport {
	const { costBps, slippageBps, scoreThreshold } = input;
	const asOf = instant(input.asOf);
	const decisionBefore = instant(input.decisionBefore);
	if (!asOf || !decisionBefore || !validSettings(input))
		throw new Error('Invalid prospective holdout cutoff, costs or score threshold');
	const schedule = holdoutSchedule(input.calendar, asOf, settings);
	const { calendar, spans, last } = schedule;
	const nextOpen = calendar[last + 1]?.open;
	if (decisionBefore <= calendar[last].close || (nextOpen && decisionBefore > nextOpen))
		throw new Error('Invalid prospective holdout decision boundary');
	const evidence: V03ProspectiveHoldoutEvidence = {
		sourceEvents: input.events.length,
		verified: 0,
		unverifiedPublication: 0,
		unverifiedEntry: 0,
		outsideWindow: 0
	};
	const decisions = verifiedProspectiveDecisions(input, schedule, asOf, decisionBefore, evidence);
	const roundTripPct = (costBps + slippageBps) / 100;
	const folds = spans.map(({ kind, from, to, exclusion }) => {
		const exclusionOpen = exclusion?.open ?? null;
		const cutoff = exclusionOpen ? instantBefore(exclusionOpen) : asOf;
		const group = decisions.filter(
			({ decisionAt }) =>
				decisionAt >= calendar[from].open! && decisionAt < (exclusionOpen ?? decisionBefore)
		);
		return {
			kind,
			fromSession: calendar[from].date,
			toSession: calendar[to].date,
			labelAsOf: exclusionOpen ? cutoff : input.asOf,
			observationCount: group.length,
			cohorts: prospectiveCohorts(group, scoreThreshold, exclusionOpen, cutoff, roundTripPct)
		};
	});
	return {
		version: V03_PROSPECTIVE_HOLDOUT_VERSION,
		settings: schedule.settings,
		asOf: input.asOf,
		decisionBefore: input.decisionBefore,
		costBps,
		slippageBps,
		scoreThreshold,
		evidence,
		folds,
		embargoes: holdoutEmbargoes(schedule, decisions)
	};
}

type WalkForwardPlanInput = Pick<
	V03ProspectiveWalkForwardPlan,
	'firstSession' | 'lastSession' | 'asOf' | 'decisionBefore'
> & { calendar: readonly Session[] };

function walkForwardSchedule(input: WalkForwardPlanInput) {
	const { firstSession, lastSession } = input;
	const asOf = instant(input.asOf);
	const decisionBefore = instant(input.decisionBefore);
	const calendar = marketDays(input.calendar);
	const indexes = new Map(calendar.map(({ date }, index) => [date, index]));
	const first = indexes.get(firstSession) ?? -1;
	const last = indexes.get(lastSession) ?? -1;
	const lastClose = calendar[last]?.close;
	const nextOpen = calendar[last + 1]?.open;
	if (
		!asOf ||
		!decisionBefore ||
		first < 0 ||
		last < first ||
		lastClose > asOf ||
		decisionBefore <= lastClose ||
		(nextOpen && decisionBefore > nextOpen) ||
		calendar
			.slice(first, last + 1)
			.some(({ open }, index) => !open || (index > 0 && open <= calendar[first + index - 1].close))
	) {
		throw new Error('Invalid walk-forward plan calendar, session range or cutoff');
	}

	const windows: V03ProspectiveWalkForwardWindow[] = [];
	let forwardThrough = last;
	for (;;) {
		const forwardFrom = forwardThrough - walkForwardSessions + 1;
		const embargoFrom = forwardFrom - walkForwardEmbargoSessions;
		const trainingFrom = embargoFrom - walkForwardTrainingSessions;
		if (trainingFrom < first) break;
		windows.push({
			kind: forwardThrough === last ? 'terminal' : 'validation',
			index: 0,
			trainingFrom: calendar[trainingFrom].date,
			trainingThrough: calendar[embargoFrom - 1].date,
			embargoFrom: calendar[embargoFrom].date,
			forwardFrom: calendar[forwardFrom].date,
			forwardThrough: calendar[forwardThrough].date,
			trainingLabelsAsOf: instantBefore(calendar[embargoFrom].open!)
		});
		forwardThrough = forwardFrom - 1;
	}
	if (windows.length < 3)
		throw new Error('A walk-forward plan needs two validation windows and one terminal window');
	windows.reverse();
	windows.forEach((window, index) => {
		window.index = index + 1;
	});

	const plan: V03ProspectiveWalkForwardPlan = {
		version: V03_PROSPECTIVE_WALK_FORWARD_VERSION,
		firstSession,
		lastSession,
		asOf,
		decisionBefore,
		trainingSessions: walkForwardTrainingSessions,
		embargoSessions: walkForwardEmbargoSessions,
		forwardSessions: walkForwardSessions,
		unusedLeadingSessions: indexes.get(windows[0].trainingFrom)! - first,
		windows
	};
	return {
		plan,
		calendar,
		indexes,
		first,
		sessions: new Map(calendar.map((day) => [day.date, day]))
	};
}

export function planV03ProspectiveWalkForward(
	input: WalkForwardPlanInput
): V03ProspectiveWalkForwardPlan {
	return walkForwardSchedule(input).plan;
}

function sameFields<T extends object>(expected: T, supplied: T): boolean {
	return Object.keys(expected).every(
		(key) => expected[key as keyof T] === supplied[key as keyof T]
	);
}

export function evaluateV03ProspectiveWalkForward(
	input: V03ProspectiveHoldoutInput,
	pinnedPlan: V03ProspectiveWalkForwardPlan
): V03ProspectiveWalkForwardReport {
	if (!validSettings(input)) throw new Error('Invalid walk-forward score threshold or costs');
	const schedule = walkForwardSchedule({
		calendar: input.calendar,
		firstSession: pinnedPlan.firstSession,
		lastSession: pinnedPlan.lastSession,
		asOf: input.asOf,
		decisionBefore: input.decisionBefore
	});
	const { plan, sessions } = schedule;
	const { windows, ...policy } = plan;
	const { windows: pinnedWindows, ...pinnedPolicy } = pinnedPlan;
	if (
		!sameFields(policy, pinnedPolicy) ||
		pinnedWindows.length !== windows.length ||
		!windows.every((window, index) => sameFields(window, pinnedWindows[index]))
	) {
		throw new Error('Walk-forward plan does not match the evaluation calendar or cutoff');
	}

	const evidence: V03ProspectiveHoldoutEvidence = {
		sourceEvents: input.events.length,
		verified: 0,
		unverifiedPublication: 0,
		unverifiedEntry: 0,
		outsideWindow: 0
	};
	const { asOf, decisionBefore } = plan;
	const decisions = verifiedProspectiveDecisions(input, schedule, asOf, decisionBefore, evidence);
	const { scoreThreshold, costBps, slippageBps } = input;
	const roundTripPct = (costBps + slippageBps) / 100;
	const validationDecisions: ProspectiveHoldoutDecision[] = [];
	const folds = windows.map((window, index) => {
		const trainingFrom = sessions.get(window.trainingFrom)!.open!;
		const embargo = sessions.get(window.embargoFrom)!.open!;
		const forwardFrom = sessions.get(window.forwardFrom)!.open!;
		const nextWindow = windows[index + 1];
		const forwardBefore = nextWindow ? sessions.get(nextWindow.forwardFrom)!.open! : decisionBefore;
		const training = decisions.filter(
			({ decisionAt }) => decisionAt >= trainingFrom && decisionAt < embargo
		);
		const forward = decisions.filter(
			({ decisionAt }) => decisionAt >= forwardFrom && decisionAt < forwardBefore
		);
		if (window.kind === 'validation') validationDecisions.push(...forward);
		return {
			window,
			training: prospectiveCohorts(
				training,
				scoreThreshold,
				embargo,
				window.trainingLabelsAsOf,
				roundTripPct
			),
			forward: prospectiveCohorts(forward, scoreThreshold, null, asOf, roundTripPct)
		};
	});
	return {
		plan,
		evidence,
		folds,
		validation: prospectiveCohorts(validationDecisions, scoreThreshold, null, asOf, roundTripPct)
	};
}
