import {
	acknowledgeRenewalEvents,
	undoRenewalAcknowledgment,
	renewalBrief,
	renewalContext,
	renewalEnabled
} from '$lib/server/insights/renewal-store.ts';
import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
	InsightsError,
	insightsContext,
	listSaved,
	removeSaved,
	updateSavedMemo,
	toPageResult
} from '$lib/server/insights/service.ts';

function context(event: RequestEvent) {
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

export const load: PageServerLoad = async (event) => {
	const service = context(event);
	const items = await listSaved(service);
	const market = event.url.searchParams.get('market');
	const selected = market === 'JP' || market === 'US' ? market : 'ALL';
	const selectedRule = event.url.searchParams.get('rule');
	const rule = selectedRule && /^[A-Z0-9_]{1,25}$/.test(selectedRule) ? selectedRule : null;
	const renewal = renewalEnabled(event.platform?.env)
		? await renewalBrief(service, selected, { savedLimit: 25, rule })
		: null;
	const aiBySubject: Record<string, { id: string; session: string; headline: string }> =
		Object.create(null);
	if (service.mode === 'private' && items.length) {
		const latest = await service.db
			.prepare(
				`SELECT r.id,s.subject,s.market,s.session,json_extract(x.result_json,'$.headline.text') AS headline
			FROM insights_saved_company w
			JOIN ai_market_runs r ON r.id=(
				SELECT a.id FROM ai_market_runs a JOIN ai_input_snapshots i ON i.hash=a.snapshot_hash
				WHERE a.owner=w.owner_key AND a.status='succeeded' AND i.kind='instrument'
				  AND i.subject=w.instrument_id AND i.market=w.market
				ORDER BY i.session DESC,a.requested_at DESC,a.id DESC LIMIT 1
			)
			JOIN ai_input_snapshots s ON s.hash=r.snapshot_hash
			JOIN ai_market_results x ON x.run_id=r.id
			WHERE w.owner_key=? AND w.mode='private'`
			)
			.bind(service.owner)
			.all<{ id: string; subject: string; market: string; session: string; headline: string }>()
			.catch(() => null);
		for (const row of latest?.results ?? []) aiBySubject[`${row.market}:${row.subject}`] = row;
	}
	return {
		mode: service.mode,
		renewal,
		rule,
		market: market === 'JP' || market === 'US' || market === 'ALL' ? market : 'ALL',
		items: (market === 'JP' || market === 'US'
			? items.filter((item) => item.market === market)
			: items
		).map((item) => ({
			...item,
			...toPageResult(item.market, { id: item.snapshotId }, item),
			ai: aiBySubject[`${item.market}:${item.company.id}`] ?? null
		}))
	};
};

export const actions = {
	ackChange: async (event) => {
		const form = await event.request.formData();
		let operation: string | null = null;
		try {
			const service = renewalContext(event);
			const ids = [...new Set(form.getAll('eventId'))];
			if (
				!ids.length ||
				ids.length > 50 ||
				ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
			)
				return fail(422, { message: '確認する変化を選んでください。' });
			operation = await acknowledgeRenewalEvents(service, ids.map(String));
		} catch (cause) {
			if (cause instanceof InsightsError) return fail(cause.status, { message: cause.message });
			return fail(503, { message: '確認済みの状態を保存できませんでした。' });
		}
		const market = form.get('market');
		const origin = form.get('from') === 'today' ? '/today' : '/saved';
		const query = new URLSearchParams();
		if (market === 'JP' || market === 'US') query.set('market', market);
		if (operation) query.set('ack', operation);
		redirect(303, query.size ? origin + '?' + query : origin);
	},
	undoChange: async (event) => {
		const form = await event.request.formData();
		const operation = form.get('operation');
		if (typeof operation !== 'string' || !/^[0-9a-f-]{36}$/.test(operation))
			return fail(422, { message: '確認直後の画面から取り消してください。' });
		const service = renewalContext(event);
		if (!(await undoRenewalAcknowledgment(service, operation)))
			return fail(409, { message: '取り消せる確認はありません。' });
		const origin = form.get('from') === 'today' ? '/today' : '/saved';
		const market = form.get('market');
		redirect(303, origin + (market === 'JP' || market === 'US' ? '?market=' + market : ''));
	},
	update: async (event) => {
		const form = await event.request.formData();
		try {
			const result = await updateSavedMemo(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				version: Number(form.get('version')),
				memo: String(form.get('memo') ?? '')
			});
			return { updated: true, ...result };
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, {
					updated: false,
					message: cause.message,
					memo: String(form.get('memo') ?? '')
				});
			return fail(503, {
				updated: false,
				message: 'メモを保存できませんでした。入力を確認してください。',
				memo: String(form.get('memo') ?? '')
			});
		}
	},
	remove: async (event) => {
		const form = await event.request.formData();
		try {
			const result = await removeSaved(context(event), {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				version: Number(form.get('version')),
				confirmMemo: form.get('confirmMemo') === 'yes'
			});
			return result;
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, { removed: false, message: cause.message });
			return fail(503, { removed: false, message: '保存を解除できませんでした。' });
		}
	}
} satisfies Actions;
