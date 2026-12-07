import { error, fail, redirect } from '@sveltejs/kit';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { PrivateWatchlistCohorts } from '$lib/server/v03/private-watchlist-cohorts.ts';
import { PrivateWatchlistHoldouts } from '$lib/server/v03/private-watchlist-holdouts.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import { holdoutMessages } from './messages.ts';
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

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const messages = holdoutMessages[event.locals.locale];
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
	const store = new PrivateWatchlistCohorts(env.DB, env.HISTORY);
	const [report, saved] = await Promise.all([id ? store.get(id) : null, store.list()]).catch(() =>
		error(503, 'Comparison reports are unavailable')
	);
	if (id && !report) error(404, 'Comparison report not found');
	const holdouts = new PrivateWatchlistHoldouts(env.DB, env.HISTORY);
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
		values,
		report,
		saved: saved.slice(0, 20),
		holdout,
		savedHoldouts,
		holdoutBefore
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
	}
} satisfies Actions;
