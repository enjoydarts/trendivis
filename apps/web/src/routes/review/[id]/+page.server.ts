import { error, fail } from '@sveltejs/kit';
import { renewalContext, renewalEnabled } from '$lib/server/insights/renewal-store.ts';
import {
	archiveObservation,
	getObservation,
	matureDemoObservation,
	reviewObservation,
	updateObservationNote
} from '$lib/server/insights/renewal-observations.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	if (!renewalEnabled(event.platform?.env)) error(404, '振り返りは現在無効です。');
	const context = renewalContext(event);
	const observation = await getObservation(
		context.db,
		context.owner,
		context.mode,
		event.params.id
	);
	if (!observation) error(404, '振り返りが見つかりません。');
	return {
		observation,
		demo: context.mode === 'demo',
		saved: event.url.searchParams.get('saved') === '1'
	};
};

export const actions: Actions = {
	fixtureMature: async (event) => {
		const context = renewalContext(event);
		if (context.mode !== 'demo') error(404);
		if (!(await matureDemoObservation(context.db, context.owner, event.params.id))) error(404);
		return { updated: true };
	},
	change: async (event) => {
		const context = renewalContext(event);
		const form = await event.request.formData();
		const version = Number(form.get('version'));
		const command = form.get('operation');
		if (!Number.isSafeInteger(version) || version < 1)
			return fail(422, { message: '振り返りを開き直してください。' });
		const result =
			command === 'archive'
				? await archiveObservation(
						context.db,
						context.owner,
						context.mode,
						event.params.id,
						version
					)
				: await updateObservationNote(
						context.db,
						context.owner,
						context.mode,
						event.params.id,
						String(form.get('note') ?? ''),
						version
					);
		return result.meta.changes
			? { updated: true }
			: fail(409, { message: '振り返りが更新されました。再読み込みしてください。' });
	},
	review: async (event) => {
		const context = renewalContext(event);
		const form = await event.request.formData();
		const item = await getObservation(context.db, context.owner, context.mode, event.params.id);
		if (!item) error(404);
		const id = form.get('resultId');
		const version = Number(form.get('version'));
		if (
			typeof id !== 'string' ||
			!Number.isInteger(version) ||
			version < 1 ||
			!item.results.some((result) => result.id === id)
		)
			return fail(422, { message: '確認する期限を選んでください。' });
		const result = await reviewObservation(context.db, context.owner, context.mode, id, version);
		return result.meta.changes
			? { reviewed: true }
			: fail(409, { message: '結果が更新されました。再読み込みしてください。' });
	}
};
