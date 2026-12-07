import { error, fail, redirect } from '@sveltejs/kit';
import { HistoricalJpReplay } from '$lib/server/historical-jp-replay.ts';
import { requireMarketData } from '$lib/server/private-market-data.ts';
import { AnalysisRequestError } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

const japanOffset = 9 * 60 * 60 * 1000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const localStamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const digest = /^[a-f0-9]{64}$/;

function japanTime(value: number) {
	return new Date(value + japanOffset).toISOString().slice(0, 19);
}

function timeFromForm(asOf: string) {
	if (!localStamp.test(asOf)) return null;
	const millis = Date.parse(`${asOf}+09:00`);
	return Number.isFinite(millis) && japanTime(millis).startsWith(asOf)
		? new Date(millis).toISOString()
		: null;
}

function readValues(form: FormData | null) {
	const read = (field: string) => {
		const values = form?.getAll(field);
		return values?.length === 1 && typeof values[0] === 'string' && values[0].length < 150
			? values[0]
			: '';
	};
	return { session: read('session'), asOf: read('asOf'), codes: read('codes') };
}

type ReplayActionError =
	'invalid_historical_replay' | 'historical_capture_unavailable' | 'unavailable';

export const load: PageServerLoad = async (event) => {
	const { env } = requireMarketData(event);
	const query = event.url.searchParams;
	const ids = query.getAll('frame');
	const [id] = ids;
	if (ids.length > 1 || (id !== undefined && !digest.test(id)))
		error(400, 'Select a valid replay frame');
	const replay = new HistoricalJpReplay(env.DB, env.HISTORY);
	const [frame, recent] = await Promise.all([id ? replay.get(id) : null, replay.list()]).catch(() =>
		error(503, 'Historical input storage is unavailable')
	);
	if (id && !frame) error(404, 'Historical replay frame not found');
	const now = japanTime(Date.now());
	const session = query.get('session') ?? '';
	const asOf = query.get('asOf') ?? '';
	const values = frame
		? {
				session: frame.session,
				asOf: japanTime(Date.parse(frame.asOf)),
				codes: frame.items.map(({ code }) => code).join(', ')
			}
		: {
				session: datePattern.test(session) ? session : now.slice(0, 10),
				asOf: timeFromForm(asOf) ? asOf : now,
				codes: ''
			};
	return { locale: event.locals.locale, values, frame, recent };
};

export const actions = {
	create: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const values = readValues(await event.request.formData().catch(() => null));
		const asOf = timeFromForm(values.asOf);
		const codes = values.codes
			.trim()
			.toUpperCase()
			.split(/[\s,、]+/)
			.filter(Boolean);
		if (!asOf || !datePattern.test(values.session) || codes.length === 0 || codes.length > 5)
			return fail(400, { values, code: 'invalid_historical_replay' as ReplayActionError });
		let id: string;
		try {
			id = (
				await new HistoricalJpReplay(env.DB, env.HISTORY).create({
					session: values.session,
					asOf,
					codes
				})
			).id;
		} catch (cause) {
			if (
				cause instanceof AnalysisRequestError &&
				(cause.code === 'invalid_historical_replay' ||
					cause.code === 'historical_capture_unavailable')
			)
				return fail(cause.status, { values, code: cause.code as ReplayActionError });
			return fail(503, { values, code: 'unavailable' as ReplayActionError });
		}
		redirect(303, `${event.url.pathname}?frame=${id}`);
	},
	advance: async (event) => {
		const { env } = requireMarketData(event);
		if (event.request.headers.get('origin') !== event.locals.authOrigin?.origin)
			error(403, 'Request origin does not match');
		const form = await event.request.formData().catch(() => null);
		const ids = form?.getAll('frame') ?? [];
		const [id] = ids;
		if (
			ids.length !== 1 ||
			typeof id !== 'string' ||
			!digest.test(id) ||
			event.url.searchParams.get('frame') !== id
		)
			error(400, 'Select a valid replay frame');
		const frame = await new HistoricalJpReplay(env.DB, env.HISTORY)
			.advance(id)
			.catch(() => undefined);
		if (frame === undefined) return fail(503, { code: 'unavailable' as ReplayActionError });
		if (!frame) error(404, 'Historical replay frame not found');
		redirect(303, `${event.url.pathname}?frame=${id}`);
	}
} satisfies Actions;
