import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	analysisKinds,
	AnalysisInputError,
	type AnalysisRequest
} from '$lib/server/ai-market/context.ts';
import {
	AnalysisRequestConflict,
	executeAnalysis,
	findAnalysis,
	markExpiredRuns,
	startAnalysis
} from '$lib/server/ai-market/runs.ts';

const owner = 'owner:1';
const uuid = /^[a-f0-9-]{36}$/;
const subjectId = /^[A-Za-z0-9:._-]{1,130}$/;
const failure = (status: number, code: string, message: string) =>
	json(
		{ error: { code, message, retryable: status === 503, request_id: crypto.randomUUID() } },
		{ status }
	);
function parseRequest(value: unknown): AnalysisRequest {
	const input = value as Partial<AnalysisRequest> | null;
	if (
		!input ||
		!analysisKinds.includes(input.kind!) ||
		(input.market !== 'JP' && input.market !== 'US') ||
		!Array.isArray(input.subjects) ||
		input.subjects.length > 5 ||
		input.subjects.some((id) => typeof id !== 'string' || !subjectId.test(id))
	) {
		throw new AnalysisInputError('分析種別、市場、対象を確認してください。');
	}
	const subjects = [...new Set(input.subjects)];
	const size = subjects.length;
	if (
		(input.kind === 'market' && size !== 0) ||
		((input.kind === 'index' || input.kind === 'sector' || input.kind === 'instrument') &&
			size !== 1) ||
		(input.kind === 'comparison' && (size < 2 || size > 4)) ||
		(input.kind === 'historical' && size < 1)
	)
		throw new AnalysisInputError('分析対象の数を確認してください。');
	if (
		input.asOf !== undefined &&
		(typeof input.asOf !== 'string' ||
			!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(input.asOf) ||
			!Number.isFinite(Date.parse(input.asOf)))
	)
		throw new AnalysisInputError('基準日時にはタイムゾーン付きの日時を指定してください。');
	return {
		kind: input.kind!,
		market: input.market,
		subjects,
		asOf: input.asOf ? new Date(input.asOf).toISOString() : undefined
	};
}
export const GET: RequestHandler = async (event) => {
	const env = event.platform?.env;
	if (!event.locals.passkeySession || env?.INSIGHTS_MODE !== 'private')
		return failure(401, 'authentication_required', 'サインインしてください。');
	if (!env.DB || !env.HISTORY)
		return failure(503, 'storage_unavailable', '保存領域を利用できません。');
	const db = env.DB;
	const [id, action, extra] = (event.params.segments ?? '').split('/');
	try {
		if (id) {
			if (!uuid.test(id) || extra || (action && action !== 'chart'))
				return failure(404, 'not_found', '分析が見つかりません。');
			const result = await findAnalysis(db, owner, id);
			if (!result) return failure(404, 'not_found', '分析が見つかりません。');
			return json(action === 'chart' ? { chart: result.chart } : result);
		}
		const p = event.url.searchParams;
		const cursor = p.get('cursor');
		let after: { id: string; requested_at: string } | null = null;
		if (cursor) {
			if (!uuid.test(cursor)) return failure(400, 'invalid_cursor', 'ページを選び直してください。');
			after = await db
				.prepare('SELECT id,requested_at FROM ai_market_runs WHERE owner=? AND id=?')
				.bind(owner, cursor)
				.first<{ id: string; requested_at: string }>();
			if (!after) return failure(400, 'invalid_cursor', 'ページを選び直してください。');
		}
		const { results } = await db
			.prepare(
				`SELECT r.id,r.status,r.error_code,r.requested_at,r.completed_at,s.kind,s.subject,s.market,s.session,
			       json_extract(r.settings_json,'$.provider') AS provider,
			       json_extract(r.settings_json,'$.model') AS model,
			       json_extract(x.result_json,'$.headline.text') AS headline,
			       (SELECT sum(cost_pico) FROM ai_llm_calls WHERE run_id=r.id) AS cost_pico,
			       (SELECT count(*) FROM ai_llm_calls WHERE run_id=r.id AND cost_pico IS NULL AND status!='not_sent') AS unknown_calls
			 FROM ai_market_runs r JOIN ai_input_snapshots s ON s.hash=r.snapshot_hash
			 LEFT JOIN ai_market_results x ON x.run_id=r.id
			 WHERE r.owner=?1
			   AND (?2 IS NULL OR s.kind=?2) AND (?3 IS NULL OR s.market=?3) AND (?4 IS NULL OR r.status=?4)
			   AND (?5 IS NULL OR s.subject=?5) AND (?6 IS NULL OR s.session=?6)
			   AND (?7 IS NULL OR json_extract(r.settings_json,'$.model')=?7)
			   AND (?8 IS NULL OR json_extract(r.settings_json,'$.provider')=?8)
			   AND (?9 IS NULL OR (r.requested_at,r.id)<(?9,?10))
			 ORDER BY r.requested_at DESC,r.id DESC LIMIT 26`
			)
			.bind(
				owner,
				p.get('kind') || null,
				p.get('market') || null,
				p.get('status') || null,
				p.get('subject') || null,
				p.get('session') || null,
				p.get('model') || null,
				p.get('provider') || null,
				after?.requested_at ?? null,
				after?.id ?? null
			)
			.all();
		return json({
			items: results.slice(0, 25),
			nextCursor: results.length > 25 ? results[24]?.id : null
		});
	} catch {
		return failure(503, 'storage_unavailable', '分析履歴を取得できません。');
	}
};
export const POST: RequestHandler = async (event) => {
	const env = event.platform?.env;
	if (!event.locals.passkeySession || env?.INSIGHTS_MODE !== 'private')
		return failure(401, 'authentication_required', 'サインインしてください。');
	if (!env.DB || !env.HISTORY)
		return failure(503, 'storage_unavailable', '保存領域を利用できません。');
	const requestKey = event.request.headers.get('Idempotency-Key');
	if (!requestKey || !/^[A-Za-z0-9._:-]{8,100}$/.test(requestKey))
		return failure(400, 'idempotency_required', '分析の識別子が必要です。');
	try {
		const raw = await event.request.text();
		if (raw.length > 8192) return failure(413, 'too_large', '入力が大きすぎます。');
		const input = JSON.parse(raw) as Record<string, unknown> | null;
		if (!input || typeof input !== 'object' || Array.isArray(input))
			return failure(400, 'invalid_input', '入力を確認してください。');
		const [id, action, extra] = (event.params.segments ?? '').split('/');
		if (id && (!uuid.test(id) || action !== 'rerun' || extra))
			return failure(404, 'not_found', '分析が見つかりません。');
		const previous = id ? await findAnalysis(env.DB, owner, id) : null;
		if (id && !previous) return failure(404, 'not_found', '分析が見つかりません。');
		const request = previous ? parseRequest(previous.context) : parseRequest(input);
		const override =
			typeof input.model === 'string' && input.model.length <= 160 ? input.model : undefined;
		if (input.model !== undefined && !override)
			return failure(400, 'invalid_model', 'モデルを確認してください。');
		await markExpiredRuns(env.DB);
		const result = await startAnalysis(env, owner, request, {
			requestKey,
			force: Boolean(id) || input.force === true,
			parent: id || undefined,
			override
		});
		if (!result.cached && result.status === 'queued') {
			const job = executeAnalysis(env, result.id).catch(() => {
				console.error('AI analysis runner failed');
			});
			if (event.platform?.ctx) event.platform.ctx.waitUntil(job);
			else await job;
		}
		return json(result, { status: result.cached ? 200 : 202 });
	} catch (error) {
		if (error instanceof AnalysisRequestConflict)
			return failure(409, 'analysis_conflict', error.message);
		if (error instanceof AnalysisInputError || error instanceof SyntaxError)
			return failure(
				400,
				'invalid_input',
				error instanceof AnalysisInputError ? error.message : 'JSONを確認してください。'
			);
		return failure(503, 'storage_unavailable', '分析を開始できません。');
	}
};
