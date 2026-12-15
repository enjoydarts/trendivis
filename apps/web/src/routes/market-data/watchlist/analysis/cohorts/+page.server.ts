import { error, fail, redirect } from '@sveltejs/kit';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { PrivateWatchlistCohorts } from '$lib/server/v03/private-watchlist-cohorts.ts';
import { PrivateWatchlistHoldouts } from '$lib/server/v03/private-watchlist-holdouts.ts';
import { PrivateWatchlistPerformance } from '$lib/server/v03/private-watchlist-performance.ts';
import { PrivateWatchlistWalkForward } from '$lib/server/v03/private-watchlist-walk-forward.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import { holdoutMessages, walkForwardMessages } from './messages.ts';
import type { Actions, PageServerLoad } from './$types';

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const stampPattern = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const reportId = /^[a-f0-9]{64}$/;
const jstOffset = 9 * 60 * 60 * 1000;
const dayMillis = 24 * 60 * 60 * 1000;
const fields = [
	'from',
	'to',
	'asOf',
	'direction',
	'scoreThreshold',
	'costBps',
	'slippageBps'
] as const;
type FormValues = Record<(typeof fields)[number], string>;
type ReportSettings = Parameters<PrivateWatchlistCohorts['run']>[0];
const holdoutFields = ['validationFrom', 'testFrom', 'embargoSessions'] as const;

function holdoutFormValues(form: FormData | null) {
	const values = { validationFrom: '', testFrom: '', embargoSessions: '2' };
	let valid = form !== null;
	for (const field of holdoutFields) {
		const entries = form?.getAll(field) ?? [];
		const value = entries[0];
		if (
			entries.length > 1 ||
			(value !== undefined && (typeof value !== 'string' || value.length > 32))
		)
			valid = false;
		if (typeof value === 'string') values[field] = value.slice(0, 32);
	}
	if (form && [...form.keys()].some((key) => !holdoutFields.some((field) => field === key)))
		valid = false;
	return { values, valid };
}

function jstLocal(utc: number) {
	return new Date(utc + jstOffset).toISOString().slice(0, 19);
}

function defaults(now: number): FormValues {
	const asOf = jstLocal(now);
	return {
		from: jstLocal(now - 29 * dayMillis).slice(0, 10),
		to: asOf.slice(0, 10),
		asOf,
		direction: 'all',
		scoreThreshold: '60',
		costBps: '10',
		slippageBps: '5'
	};
}

function formValues(form: FormData | null) {
	const values = {} as FormValues;
	let valid = form !== null;
	for (const field of fields) {
		const entries = form?.getAll(field) ?? [];
		const value = entries[0];
		if (entries.length !== 1 || typeof value !== 'string' || value.length > 32) valid = false;
		values[field] = typeof value === 'string' ? value.slice(0, 32) : '';
	}
	if (form && [...form.keys()].some((field) => !fields.some((allowed) => field === allowed)))
		valid = false;
	return { values, valid };
}

function calendarDate(value: string) {
	if (!datePattern.test(value)) return false;
	const stamp = Date.parse(value);
	return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}

function finiteDecimal(value: string) {
	return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
}

function settingsFrom(values: FormValues): ReportSettings | null {
	const stamp = stampPattern.exec(values.asOf);
	const { from, to, direction } = values;
	if (
		!calendarDate(from) ||
		!calendarDate(to) ||
		from > to ||
		!stamp ||
		!calendarDate(stamp[1]) ||
		(direction !== 'all' && direction !== 'bull' && direction !== 'bear')
	)
		return null;
	const asOf = new Date(
		`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4] ?? '00'}+09:00`
	).toISOString();
	const scoreThreshold = finiteDecimal(values.scoreThreshold);
	const costBps = finiteDecimal(values.costBps);
	const slippageBps = finiteDecimal(values.slippageBps);
	if (
		!Number.isFinite(scoreThreshold) ||
		scoreThreshold > 100 ||
		!Number.isFinite(costBps) ||
		!Number.isFinite(slippageBps) ||
		costBps > 1000 ||
		slippageBps > 1000
	)
		return null;
	return { from, to, asOf, direction, scoreThreshold, costBps, slippageBps };
}

function isReportId(value: string | undefined): value is string {
	return value !== undefined && reportId.exec(value)?.[0] === value;
}

function walkForwardSelection(url: URL, invalid: string) {
	const reports = url.searchParams.getAll('report');
	const plans = url.searchParams.getAll('walkForward');
	const [parentId] = reports;
	const [planId] = plans;
	if (
		reports.length !== 1 ||
		!isReportId(parentId) ||
		plans.length > 1 ||
		(planId !== undefined && !isReportId(planId))
	)
		error(400, invalid);
	const context = new URLSearchParams({ report: parentId });
	for (const key of ['holdout', 'holdoutBefore']) {
		const values = url.searchParams.getAll(key);
		if (values.length > 1 || (values.length === 1 && !isReportId(values[0]))) error(400, invalid);
		if (values.length) context.set(key, values[0]);
	}
	return { parentId, planId, context };
}

function walkForwardFailure(cause: unknown, messages: (typeof walkForwardMessages)['en']) {
	if (cause instanceof AnalysisRequestError) {
		if (cause.code === 'private_walk_forward_range')
			return fail(cause.status, { walkForwardCode: 'private_walk_forward_range' } as const);
		if (cause.code === 'private_walk_forward_legacy_source')
			return fail(cause.status, { walkForwardCode: 'private_walk_forward_legacy_source' } as const);
		if (cause.status === 404) error(404, messages.notFound);
	}
	return fail(503, { walkForwardCode: 'unavailable' } as const);
}

async function loadPerformance(
	store: PrivateWatchlistPerformance,
	reportId: string,
	params: URLSearchParams
) {
	const rules = params.getAll('performanceRule');
	const periods = params.getAll('performanceHorizon');
	const [strategy] = rules;
	const [period = '1'] = periods;
	const horizon = ([1, 5, 20, 60] as const).find((value) => String(value) === period);
	const valid =
		rules.length <= 1 &&
		periods.length <= 1 &&
		(strategy?.length ?? 0) <= 64 &&
		horizon !== undefined;
	if (valid) {
		try {
			const performance = await store.get(reportId, { strategy: strategy || undefined, horizon });
			return { performance, performanceError: performance ? null : ('unavailable' as const) };
		} catch (cause) {
			if (!(cause instanceof AnalysisRequestError) || cause.code !== 'invalid_performance_filter')
				return { performance: null, performanceError: 'unavailable' as const };
		}
	}
	const performance = await store.get(reportId).catch(() => null);
	return {
		performance,
		performanceError: performance ? ('invalid_filter' as const) : ('unavailable' as const)
	};
}

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const messages = holdoutMessages[event.locals.locale];
	const walkMessages = walkForwardMessages[event.locals.locale];
	const ids = event.url.searchParams.getAll('report');
	const [id] = ids;
	if (ids.length > 1 || (id !== undefined && !reportId.test(id)))
		error(400, 'Select a valid comparison report');
	const holdoutIds = event.url.searchParams.getAll('holdout');
	const [holdoutId] = holdoutIds;
	if (holdoutIds.length > 1 || (holdoutId !== undefined && (!id || !reportId.test(holdoutId))))
		error(400, messages.invalidLink);
	const cursors = event.url.searchParams.getAll('holdoutBefore');
	const [holdoutBefore] = cursors;
	if (cursors.length > 1 || (holdoutBefore !== undefined && (!id || !reportId.test(holdoutBefore))))
		error(400, messages.invalidCursor);
	const plans = event.url.searchParams.getAll('walkForward');
	const [walkForwardId] = plans;
	if (plans.length > 1 || (walkForwardId !== undefined && (!id || !isReportId(walkForwardId))))
		error(400, walkMessages.invalidLink);
	const store = new PrivateWatchlistCohorts(env.DB, env.HISTORY);
	const [report, saved] = await Promise.all([id ? store.get(id) : null, store.list()]).catch(() =>
		error(503, 'Comparison reports are unavailable')
	);
	if (id && !report) error(404, 'Comparison report not found');
	const holdouts = new PrivateWatchlistHoldouts(env.DB, env.HISTORY);
	const performanceLoad = report
		? loadPerformance(
				new PrivateWatchlistPerformance(env.DB, env.HISTORY),
				report.id,
				event.url.searchParams
			)
		: { performance: null, performanceError: null };
	const [holdout, savedHoldouts] = await Promise.all([
		id && holdoutId ? holdouts.get(id, holdoutId) : null,
		id ? holdouts.list(id, holdoutBefore) : null
	]).catch((cause: unknown) => {
		if (cause instanceof AnalysisRequestError) {
			if (cause.code === 'invalid_private_holdout_cursor')
				error(cause.status, messages.invalidCursor);
			if (cause.status === 404) error(404, messages.notFound);
		}
		if (!holdoutId && !holdoutBefore) return [null, null] as const;
		error(503, messages.unavailable);
	});
	if (
		holdoutId &&
		(!holdout || holdout.parentId !== id || holdout.sourceHash !== report?.sourceHash)
	)
		error(404, messages.notFound);
	let walkForward = null;
	let walkForwardUnavailable = false;
	if (report) {
		try {
			walkForward = await new PrivateWatchlistWalkForward(env.DB, env.HISTORY).getPlan(
				report.id,
				walkForwardId
			);
		} catch (cause) {
			if (walkForwardId) {
				if (cause instanceof AnalysisRequestError && cause.status === 404)
					error(404, walkMessages.notFound);
				error(503, walkMessages.unavailable);
			}
			walkForwardUnavailable = true;
		}
		if (walkForwardId && (!walkForward || walkForward.id !== walkForwardId))
			error(404, walkMessages.notFound);
		if (
			walkForward &&
			(walkForward.parentId !== report.id || walkForward.sourceHash !== report.sourceHash)
		)
			error(404, walkMessages.notFound);
	}
	const values = report
		? {
				from: report.settings.from,
				to: report.settings.to,
				asOf: jstLocal(Date.parse(report.settings.asOf)),
				direction: report.settings.direction,
				scoreThreshold: String(report.settings.scoreThreshold),
				costBps: String(report.settings.costBps),
				slippageBps: String(report.settings.slippageBps)
			}
		: defaults(Date.now());
	return {
		locale: event.locals.locale,
		mode: env.INSIGHTS_MODE === 'private' ? 'private' : 'non-private',
		values,
		report,
		saved: saved.slice(0, 20),
		holdout,
		savedHoldouts,
		holdoutBefore,
		walkForward,
		walkForwardId,
		walkForwardUnavailable,
		...(await performanceLoad)
	};
};

export const actions = {
	run: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin) {
			error(403, 'Request origin does not match');
		}
		const { values, valid } = formValues(await event.request.formData().catch(() => null));
		const settings = valid ? settingsFrom(values) : null;
		if (!settings) return fail(400, { values, code: 'invalid_cohort_settings' as const });
		let id: string;
		try {
			const report = await new PrivateWatchlistCohorts(env.DB, env.HISTORY).run(settings);
			id = report.id;
		} catch (cause) {
			if (
				cause instanceof AnalysisRequestError &&
				(cause.code === 'invalid_cohort_settings' || cause.code === 'cohort_too_large')
			) {
				return fail(cause.status, { values, code: cause.code } as const);
			}
			return fail(503, { values, code: 'unavailable' as const });
		}
		redirect(303, `${event.url.pathname}?${new URLSearchParams({ report: id })}`);
	},
	holdout: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const messages = holdoutMessages[event.locals.locale];
		const ids = event.url.searchParams.getAll('report');
		const [parentId] = ids;
		if (
			ids.length !== 1 ||
			!reportId.test(parentId) ||
			event.url.searchParams.has('holdout') ||
			event.url.searchParams.has('holdoutBefore')
		)
			error(400, messages.invalidLink);
		const { values: holdoutValues, valid } = holdoutFormValues(
			await event.request.formData().catch(() => null)
		);
		const { validationFrom, testFrom, embargoSessions } = holdoutValues;
		const gap =
			embargoSessions === '' ? 2 : /^\d+$/.test(embargoSessions) ? Number(embargoSessions) : NaN;
		if (
			!valid ||
			(validationFrom && !calendarDate(validationFrom)) ||
			(testFrom && !calendarDate(testFrom)) ||
			!Number.isSafeInteger(gap)
		)
			return fail(422, { holdoutValues, holdoutCode: 'invalid_private_holdout' as const });
		let id: string;
		try {
			const result = await new PrivateWatchlistHoldouts(env.DB, env.HISTORY).run(parentId, {
				validationFrom: validationFrom || undefined,
				testFrom: testFrom || undefined,
				embargoSessions: gap
			});
			id = result.id;
		} catch (cause) {
			if (cause instanceof AnalysisRequestError && cause.status === 404)
				error(404, messages.notFound);
			if (cause instanceof AnalysisRequestError && cause.code === 'invalid_private_holdout')
				return fail(cause.status, { holdoutValues, holdoutCode: cause.code } as const);
			return fail(503, { holdoutValues, holdoutCode: 'unavailable' as const });
		}
		redirect(
			303,
			`${event.url.pathname}?${new URLSearchParams({ report: parentId, holdout: id })}#holdout`
		);
	},
	createWalkForward: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const messages = walkForwardMessages[event.locals.locale];
		const { parentId, planId, context } = walkForwardSelection(event.url, messages.invalidLink);
		if (planId !== undefined) error(400, messages.invalidLink);
		let id: string;
		try {
			({ id } = await new PrivateWatchlistWalkForward(env.DB, env.HISTORY).createPlan(parentId));
		} catch (cause) {
			return walkForwardFailure(cause, messages);
		}
		context.set('walkForward', id);
		redirect(303, `${event.url.pathname}?${context}#walk-forward`);
	},
	evaluateWalkForward: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const messages = walkForwardMessages[event.locals.locale];
		const { parentId, planId, context } = walkForwardSelection(event.url, messages.invalidLink);
		if (!planId) error(400, messages.invalidLink);
		try {
			await new PrivateWatchlistWalkForward(env.DB, env.HISTORY).evaluate(parentId, planId);
		} catch (cause) {
			return walkForwardFailure(cause, messages);
		}
		context.set('walkForward', planId);
		redirect(303, `${event.url.pathname}?${context}#walk-forward`);
	}
} satisfies Actions;
