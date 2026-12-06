import { json } from '@sveltejs/kit';
import { apiError, respond } from '$lib/server/api.ts';
import { isMarket } from '$lib/server/workbench.ts';

export const GET = respond(async ({ locals }) => json({ runs: await locals.workbench.runs() }));

export const POST = respond(async ({ request, locals }) => {
	const key = request.headers.get('Idempotency-Key');
	if (!key || !/^[A-Za-z0-9._-]{1,128}$/.test(key)) {
		return apiError(
			400,
			'invalid_idempotency_key',
			'Idempotency-Key must contain 1 to 128 letters, digits, dots, hyphens or underscores'
		);
	}
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return apiError(400, 'invalid_body', 'Expected a JSON fixture run request');
	}
	if (
		!body ||
		typeof body !== 'object' ||
		!('mode' in body) ||
		body.mode !== 'fixture' ||
		!('market' in body) ||
		!isMarket(body.market)
	) {
		return apiError(400, 'invalid_run', 'Expected a fixture run for US or JP');
	}
	const run = await locals.workbench.scan(body.market, key);
	return json(run, { status: 201 });
});
