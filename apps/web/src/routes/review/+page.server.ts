import { digestItems, previewRenewalDigest } from '$lib/server/insights/renewal-delivery.ts';
import { listReady } from '$lib/server/insights/renewal-observations.ts';
import { error, fail, redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import {
	renewalContext,
	renewalEnabled,
	renewalEvent,
	renewalBrief
} from '$lib/server/insights/renewal-store.ts';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import {
	createObservation,
	listObservations,
	reviewObservation
} from '$lib/server/insights/renewal-observations.ts';
import { demoExperiment, scoreExperiment } from '$lib/server/insights/renewal-experiments.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	if (!renewalEnabled(event.platform?.env)) error(404, '振り返りは現在無効です。');
	const context = renewalContext(event);
	const all = await listObservations(context.db, context.owner, context.mode);
	const market = event.url.searchParams.get('market');
	const horizon = Number(event.url.searchParams.get('horizon'));
	const items = all.filter(
		(item) =>
			((market !== 'JP' && market !== 'US') || item.market === market) &&
			(![1, 5, 20].includes(horizon) || item.horizon === horizon)
	);
	const pending = items.some((item) => item.result_state !== 'scheduled' && !item.reviewed_at);
	const choice = event.url.searchParams.get('tab');
	const tab =
		choice === 'digest' ||
		choice === 'models' ||
		choice === 'all' ||
		choice === 'tracking' ||
		choice === 'results'
			? choice
			: pending
				? 'results'
				: 'tracking';
	const digest =
		tab === 'digest'
			? await Promise.all([
					renewalBrief(context, 'ALL'),
					listReady(context.db, context.owner, context.mode)
				]).then(([brief, ready]) => previewRenewalDigest(digestItems({ ...brief, ready })))
			: null;
	return {
		digest,
		items: items.filter(
			(item) =>
				tab === 'all' ||
				(item.status !== 'archived' &&
					(tab === 'results'
						? item.result_state !== 'scheduled' && !item.reviewed_at
						: item.result_state === 'scheduled'))
		),
		tab,
		market,
		horizon,
		experiment:
			tab === 'models' && context.mode === 'demo'
				? scoreExperiment(demoExperiment(), horizon === 1 || horizon === 20 ? horizon : 5)
				: null
	};
};

export const actions: Actions = {
	observe: async (event) => {
		if (!renewalEnabled(event.platform?.env))
			return fail(404, { message: '振り返りは現在無効です。' });
		const context = renewalContext(event);
		const form = await event.request.formData();
		const eventId = form.get('eventId');
		const requestId = form.get('clientRequestId');
		if (typeof eventId !== 'string' || typeof requestId !== 'string')
			return fail(422, { message: '観察を保存する事象を選んでください。' });
		const change = await renewalEvent(context, eventId);
		if (!change) return fail(404, { message: '観察の根拠が見つかりません。' });
		const selected = [1, 5, 20].filter((horizon) => form.get(`horizon-${horizon}`) === 'on');
		const calendarYears =
			context.mode === 'private' ? await readExchangeCalendarYears(context.db) : undefined;
		let anchor: { session: string; snapshotId: string } | undefined;
		if (form.get('anchor') !== 'event' && context.store) {
			const newest = await context.store.getLatestSummary(change.market);
			if (!newest || newest.session < change.session)
				return fail(409, { message: '最新の確定版がまだ揃っていません。' });
			if (newest.session > change.session) {
				const catalog = await context.store.getCatalog(change.market, newest.snapshotId);
				if (
					!catalog?.companies.some(({ id, close }) => id === change.instrumentId && close !== null)
				) {
					return fail(409, {
						message: 'この銘柄の最新確定値がありません。当時からの観察を選んでください。'
					});
				}
				anchor = { session: newest.session, snapshotId: newest.snapshotId };
			}
		}
		const observation = await createObservation(context.db, {
			owner: context.owner,
			mode: context.mode,
			event: change,
			clientRequestId: requestId,
			horizons: selected.length ? selected : [5],
			note: String(form.get('note') ?? ''),
			calendarYears,
			anchor
		}).catch(() => null);
		if (!observation)
			return fail(422, {
				message: '期限を設定できませんでした。取引カレンダーと入力を確認してください。'
			});
		redirect(303, resolve('/review/[id]', { id: observation.id }) + '?saved=1');
	},
	review: async (event) => {
		const context = renewalContext(event);
		const form = await event.request.formData();
		const resultId = form.get('resultId');
		const version = Number(form.get('version'));
		if (typeof resultId !== 'string' || !Number.isInteger(version) || version < 1)
			return fail(422, { message: '確認する期限を選んでください。' });
		const result = await reviewObservation(
			context.db,
			context.owner,
			context.mode,
			resultId,
			version
		);
		if (!result.meta.changes)
			return fail(409, { message: '振り返りが更新されました。再読み込みしてください。' });
		return { reviewed: true };
	}
};
