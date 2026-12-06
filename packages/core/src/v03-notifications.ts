import type { SignalEvent } from '../../contracts/src/index.ts';

export const V03_NOTIFICATION_COOLDOWN_SESSIONS = 5;

export interface V03NotificationInput {
	/** Previously published events and current events from the same market. */
	events: readonly SignalEvent[];
	/** Scheduled market dates in ascending order, covering the supplied event history. */
	sessions: readonly string[];
	session: string;
	asOf: string;
	cooldownSessions?: number;
}

type PreviewEvent = Pick<
	SignalEvent,
	'event_id' | 'instrument_id' | 'strategy_id' | 'direction' | 'observed_date'
>;

export type V03NotificationPreview = PreviewEvent &
	(
		| { status: 'ready'; reason: null; previous_event_id: null }
		| { status: 'suppressed'; reason: 'cooldown' | 'duplicate'; previous_event_id: string }
	);

function isDate(value: string) {
	return (
		/^\d{4}-\d\d-\d\d$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().slice(0, 10) === value
	);
}

function utcObservable(value: string | undefined) {
	const match = value?.match(
		/^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/
	);
	if (!match || !isDate(match[1].slice(0, 10))) return null;
	return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

function compareText(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

interface Observation {
	event: SignalEvent;
	day: number;
	available: string;
}

/** Replay observable events and preview the requested session without delivering notifications. */
export function previewV03Notifications(input: V03NotificationInput): V03NotificationPreview[] {
	const { events, sessions, session } = input;
	const cooldown = input.cooldownSessions ?? V03_NOTIFICATION_COOLDOWN_SESSIONS;
	if (!Number.isSafeInteger(cooldown) || cooldown < 1) {
		throw new RangeError('Notification cooldown must be a positive whole number of sessions');
	}
	if (sessions.some((date, index) => !isDate(date) || (index > 0 && date <= sessions[index - 1]))) {
		throw new RangeError('Notification calendar dates must be valid and strictly ascending');
	}
	const ordinals = new Map(sessions.map((date, index) => [date, index]));
	const target = ordinals.get(session);
	if (target === undefined)
		throw new RangeError('Notification session must be part of the calendar');
	const cutoff = utcObservable(input.asOf);
	if (!cutoff) throw new RangeError('Notification asOf must be a UTC timestamp');

	const observed: Observation[] = [];
	for (const event of events) {
		const day = ordinals.get(event.observed_date);
		const available = utcObservable(event.observed_at);
		if (day === undefined || day > target || !available || available > cutoff) continue;
		if (!isDate(event.event_date) || event.event_date > event.observed_date) continue;
		observed.push({ event, day, available });
	}
	observed.sort(
		(a, b) =>
			compareText(a.available, b.available) ||
			a.day - b.day ||
			compareText(a.event.event_id, b.event.event_id)
	);

	const seen = new Set<string>();
	const applicable = new Set<string>();
	const ready = new Map<string, Observation>();
	const result: V03NotificationPreview[] = [];
	for (const observation of observed) {
		const { event, day } = observation;
		const { event_id, instrument_id, strategy_id, direction, observed_date } = event;
		const identity = JSON.stringify([instrument_id, strategy_id, direction]);
		const base = { event_id, instrument_id, strategy_id, direction, observed_date };
		const previous = ready.get(identity);
		let preview: V03NotificationPreview;
		if (seen.has(event_id)) {
			preview = { ...base, status: 'suppressed', reason: 'duplicate', previous_event_id: event_id };
		} else if (previous && day - previous.day < cooldown) {
			preview = {
				...base,
				status: 'suppressed',
				reason: 'cooldown',
				previous_event_id: previous.event.event_id
			};
		} else {
			ready.set(identity, observation);
			preview = { ...base, status: 'ready', reason: null, previous_event_id: null };
		}
		seen.add(event_id);
		if (day === target && !applicable.has(event_id)) {
			applicable.add(event_id);
			result.push(preview);
		}
	}
	return result;
}
