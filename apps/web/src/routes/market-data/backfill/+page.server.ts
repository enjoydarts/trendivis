import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import {
	exchangeSessions,
	isProviderSession,
	JquantsBackfillCalendarError,
	JQUANTS_BACKFILL_CALENDAR_LIMITS,
	jquantsBackfillEligibleRange,
	parseJquantsBackfillCalendarCsv
} from '@trendivis/providers';
import {
	JQuantsBackfillError,
	JQuantsBackfillStore
} from '$lib/server/market-jquants-backfill-store.ts';
import { marketBackfillMode } from '$lib/server/market-jquants-backfill-runner.ts';
import { scheduledScanDate } from '$lib/server/market-scan-schedule.ts';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import type { Actions, PageServerLoad } from './$types';

const pageSize = 25;
const calendarBytes = JQUANTS_BACKFILL_CALENDAR_LIMITS.fileBytes;
const formOverhead = 16 * 1024;
const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Operation = 'start' | 'continue' | 'pause';

class FormProblem extends Error {
	constructor(
		readonly status: number,
		readonly code: string
	) {
		super(code);
	}
}

function access(event: RequestEvent) {
	const { env } = requireMarketData(event);
	const configured: unknown = 'MARKET_BACKFILL_MODE' in env ? env.MARKET_BACKFILL_MODE : null;
	const requested = marketBackfillMode(typeof configured === 'string' ? configured : undefined);
	const mode =
		requested === 'fixture' && (env.INSIGHTS_MODE === 'private' || env.FIXTURE_MODE !== 'enabled')
			? 'disabled'
			: (requested ?? 'disabled');
	return { env, mode, lane: mode === 'fixture' ? 'fixture' : 'live' } as const;
}

function actionAccess(event: RequestEvent) {
	const context = access(event);
	if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
		error(403, 'Request origin does not match');
	return context;
}

async function boundedForm(request: Request, maxSize: number) {
	const contentType = request.headers.get('content-type');
	if (
		!request.body ||
		!/^(multipart\/form-data|application\/x-www-form-urlencoded)(?:;|$)/i.test(contentType ?? '')
	)
		throw new FormProblem(400, 'invalid_form');

	let readBytes = 0;
	if (Number(request.headers.get('content-length')) > maxSize)
		throw new FormProblem(413, 'upload_too_large');

	const body = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				readBytes += chunk.byteLength;
				if (readBytes > maxSize) throw new FormProblem(413, 'upload_too_large');
				controller.enqueue(chunk);
			}
		})
	);
	try {
		return await new Response(body, { headers: { 'content-type': contentType ?? '' } }).formData();
	} catch {
		if (readBytes > maxSize) throw new FormProblem(413, 'upload_too_large');
		throw new FormProblem(400, 'invalid_form');
	}
}

function stringField(form: FormData, name: string) {
	const entries = form.getAll(name);
	const [value] = entries;
	if (entries.length !== 1 || typeof value !== 'string' || value.length > 100)
		throw new FormProblem(400, 'invalid_form');
	return value;
}

function verifyFields(form: FormData, names: readonly string[]) {
	if ([...form.keys()].some((name) => !names.includes(name)))
		throw new FormProblem(400, 'invalid_form');
}

function getId(form: FormData, name: 'runId' | 'previewId') {
	verifyFields(form, [name]);
	const id = stringField(form, name);
	if (!runIdPattern.test(id)) throw new FormProblem(400, 'invalid_form');
	return id;
}

function ranges(now: number, latestReadySession: string | null) {
	return latestReadySession
		? {
				free: jquantsBackfillEligibleRange({
					profile: 'free',
					now,
					latestReady: latestReadySession
				}),
				light: jquantsBackfillEligibleRange({
					profile: 'light',
					now,
					latestReady: latestReadySession
				})
			}
		: null;
}

function actionFailure(cause: unknown) {
	if (
		cause instanceof FormProblem ||
		cause instanceof JQuantsBackfillError ||
		cause instanceof JquantsBackfillCalendarError
	)
		return { status: cause.status, code: cause.code };
	return { status: 503, code: 'unavailable' };
}

function selectedRun(url: URL) {
	const ids = url.searchParams.getAll('run');
	if (ids.length > 1 || (ids[0] !== undefined && !runIdPattern.test(ids[0])))
		error(400, 'Select a valid backfill plan');
	return ids[0];
}

export const load: PageServerLoad = async (event) => {
	const { env, mode, lane } = access(event);
	const id = selectedRun(event.url);
	const rawPage = event.url.searchParams.get('page') ?? '';
	const requestedPage = /^[1-9]\d{0,8}$/.test(rawPage) ? Number(rawPage) : 1;
	const now = Date.now();
	const calendarYears = mode === 'live' ? await readExchangeCalendarYears(env.DB) : undefined;
	const latestReadySession = scheduledScanDate('JP', now, calendarYears);
	const store = new JQuantsBackfillStore(env.DB);
	const run = await (id ? store.get(id) : store.current(lane)).catch(() =>
		error(503, 'Backfill plans are unavailable')
	);
	if (id && (!run || run.mode !== lane)) error(404, 'Backfill plan not found');
	const accessible = run?.mode === lane ? run : null;
	const totalPages = Math.max(1, Math.ceil((accessible?.sessionCount ?? 0) / pageSize));
	const page = Math.min(requestedPage, totalPages);
	const offset = (page - 1) * pageSize;
	const cursor = accessible?.cursor;
	const [dates, next] = accessible
		? await Promise.all([
				store.listDates(accessible.runId, { offset, limit: pageSize }),
				cursor !== undefined &&
				cursor < accessible.sessionCount &&
				(cursor < offset || cursor >= offset + pageSize)
					? store.listDates(accessible.runId, { offset: cursor, limit: 1 })
					: []
			]).catch(() => error(503, 'Backfill dates are unavailable'))
		: [[], []];
	const currentDate =
		next[0]?.sessionDate ?? dates.find((date) => date.ordinal === cursor)?.sessionDate ?? null;
	return {
		mode,
		latestReadySession,
		ranges: ranges(now, latestReadySession),
		run: accessible,
		page,
		totalPages,
		dates,
		currentDate
	};
};

function runPath(id: string, selectedPage?: string) {
	const params = new URLSearchParams({ run: id });
	if (selectedPage && /^[1-9]\d{0,8}$/.test(selectedPage)) params.set('page', selectedPage);
	return `/market-data/backfill?${params}#backfill-progress`;
}

async function changeRun(event: RequestEvent, operation: Operation) {
	const { env, mode, lane } = actionAccess(event);
	if (mode === 'disabled') return fail(409, { controlError: 'disabled' } as const);
	let id: string;
	try {
		id = getId(await boundedForm(event.request, formOverhead), 'runId');
		const selected = selectedRun(event.url);
		if (selected && id !== selected) throw new FormProblem(400, 'invalid_form');
		const store = new JQuantsBackfillStore(env.DB);
		const run = await store.get(id);
		if (!run || run.mode !== lane) throw new FormProblem(404, 'run_not_found');
		if (operation === 'pause') {
			if (run.status !== 'running') throw new FormProblem(409, 'invalid_transition');
			if (!(await store.pause(id))) throw new FormProblem(409, 'invalid_transition');
		} else {
			const started = run.startedAt !== null;
			if (run.status !== 'paused' || started !== (operation === 'continue'))
				throw new FormProblem(409, 'invalid_transition');
			if (!(await store.resume(id, { started: operation === 'continue' })))
				throw new FormProblem(409, 'invalid_transition');
		}
	} catch (cause) {
		const failure = actionFailure(cause);
		return fail(failure.status, { controlError: failure.code });
	}
	redirect(303, runPath(id, event.url.searchParams.get('page') ?? undefined));
}

export const actions = {
	preview: async (event) => {
		const { env, mode, lane } = actionAccess(event);
		if (mode === 'disabled') return fail(409, { controlError: 'disabled' } as const);
		let values = { profile: 'free', from: '', to: '' };
		try {
			const form = await boundedForm(event.request, calendarBytes + formOverhead);
			verifyFields(form, ['profile', 'from', 'to', 'calendar']);
			const profile = stringField(form, 'profile');
			const from = stringField(form, 'from');
			const to = stringField(form, 'to');
			values = { profile, from, to };
			if (
				(profile !== 'free' && profile !== 'light') ||
				!isProviderSession(from) ||
				!isProviderSession(to) ||
				from > to
			)
				throw new FormProblem(400, 'invalid_backfill_range');
			const now = Date.now();
			const calendarYears = lane === 'live' ? await readExchangeCalendarYears(env.DB) : undefined;
			const latestReadySession = scheduledScanDate('JP', now, calendarYears);
			if (!latestReadySession) throw new FormProblem(422, 'calendar_unavailable');
			const window = jquantsBackfillEligibleRange({
				profile,
				now,
				latestReady: latestReadySession
			});
			if (from < window.from || to > window.to)
				throw new FormProblem(422, 'backfill_range_outside_entitlement');
			const uploads = form.getAll('calendar');
			const [upload] = uploads;
			if (
				uploads.length > 1 ||
				(upload !== undefined && upload !== '' && !(upload instanceof File))
			)
				throw new FormProblem(400, 'invalid_form');
			const file = upload instanceof File ? upload : null;
			if (file && file.size > calendarBytes) throw new FormProblem(413, 'calendar_too_large');
			const builtIn = exchangeSessions('JP', from, to, calendarYears);
			if (!builtIn && !file?.size) throw new FormProblem(422, 'calendar_unavailable');
			const evidence =
				!builtIn && file?.size
					? await parseJquantsBackfillCalendarCsv(new Uint8Array(await file.arrayBuffer()), {
							from,
							to
						})
					: null;
			const store = new JQuantsBackfillStore(
				env.DB,
				evidence
					? {
							calendarYears,
							calendar: () => ({
								source: evidence.source,
								hash: evidence.digest,
								coverage: { from: evidence.from, to: evidence.to },
								// Whole-day bound for past trading dates only; the official CSV carries no close times.
								sessions: evidence.sessions.map((date) => ({
									date,
									closesAt: `${date}T23:59:59.999+09:00`
								}))
							})
						}
					: { calendarYears }
			);
			const preview = await store.preview({ from, to, mode: lane, latestReadySession });
			return { preview, values, window };
		} catch (cause) {
			const failure = actionFailure(cause);
			return fail(failure.status, { previewError: failure.code, values });
		}
	},
	confirm: async (event) => {
		const { env, mode, lane } = actionAccess(event);
		if (mode === 'disabled') return fail(409, { controlError: 'disabled' } as const);
		let id: string;
		try {
			const previewId = getId(await boundedForm(event.request, formOverhead), 'previewId');
			const store = new JQuantsBackfillStore(env.DB);
			const preview = await store.getPreview(previewId);
			if (!preview || preview.mode !== lane) throw new FormProblem(404, 'preview_not_found');
			id = (await store.commit(previewId, lane)).runId;
		} catch (cause) {
			const failure = actionFailure(cause);
			return fail(failure.status, { controlError: failure.code });
		}
		redirect(303, runPath(id));
	},
	start: (event) => changeRun(event, 'start'),
	continue: (event) => changeRun(event, 'continue'),
	pause: (event) => changeRun(event, 'pause')
} satisfies Actions;
