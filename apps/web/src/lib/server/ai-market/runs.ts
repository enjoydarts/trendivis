import { analysisSelectionSchema, renderAnalysisSelection } from './analysis-selection.ts';
import { approvedInsights } from './approved-insights.ts';
import { buildMarketContext, type AnalysisRequest, type MarketContext } from './context.ts';
import { proposedBudget, jstDate, usageCost, type PriceRates } from './costs.ts';
import { maySendMarketData, type LlmProvider } from './data-policy.ts';
import { aggregatePromptVersion, analysisPrompt, promptVersion } from './prompt.ts';
import { callLlm } from './providers.ts';
import { AnalysisValidationError, validateAnalysisResult } from './result-validation.ts';
import { resolveOpenRouterApiKey, type OpenRouterKeyBindings } from './credentials.ts';
import { quoteOpenRouterModel, saveOpenRouterModelPrice } from './model-prices.ts';

export type KeyBindings = OpenRouterKeyBindings & {
	TRENDIVIS_OPENAI_KEY?: string;
	TRENDIVIS_ANTHROPIC_KEY?: string;
};
export type AnalysisEnv = KeyBindings & { DB: D1Database; HISTORY: R2Bucket };

type Settings = {
	provider: LlmProvider;
	model: string;
	max_output_tokens: number;
	upstream_provider: string | null;
	price_id: string;
	rates_json: string;
};
type Run = {
	id: string;
	owner: string;
	requested_at: string;
	snapshot_hash: string;
	settings_json: string | null;
	status: string;
	error_code: string | null;
	parent_id?: string | null;
};
type InputRow = {
	context_json: string;
	chart_json: string;
	kind: string;
	market: string;
	subject: string;
	session: string;
};
export class AnalysisRequestConflict extends Error {}
const now = () => new Date().toISOString();
function requestRecord(db: D1Database, owner: string, key: string) {
	return db
		.prepare(
			`SELECT id,status,request_hash FROM ai_market_runs WHERE owner=?1 AND request_key=?2
		 UNION ALL SELECT r.id,r.status,k.request_hash FROM ai_cached_request_keys k
		 JOIN ai_market_runs r ON r.id=k.run_id WHERE k.owner=?1 AND k.request_key=?2 LIMIT 1`
		)
		.bind(owner, key)
		.first<{ id: string; status: string; request_hash: string }>();
}

async function recordCacheHit(
	db: D1Database,
	owner: string,
	key: string,
	hash: string,
	runId: string
) {
	await db
		.prepare(
			`INSERT OR IGNORE INTO ai_cached_request_keys(owner,request_key,request_hash,run_id)
		 SELECT ?1,?2,?3,?4 WHERE NOT EXISTS(SELECT 1 FROM ai_market_runs WHERE owner=?1 AND request_key=?2)`
		)
		.bind(owner, key, hash, runId)
		.run();
	const record = await requestRecord(db, owner, key);
	if (!record || record.request_hash !== hash)
		throw new AnalysisRequestConflict('同じリクエストキーに異なる分析が指定されています。');
	return { id: record.id, status: record.status, cached: true };
}

async function digest(value: string) {
	const result = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function startAnalysis(
	env: AnalysisEnv,
	owner: string,
	request: AnalysisRequest,
	options: {
		requestKey: string;
		force?: boolean;
		parent?: string;
		override?: string;
		expectedSession?: string;
	}
) {
	const db = env.DB;
	const requestHash = await digest(
		JSON.stringify({
			request,
			force: Boolean(options.force),
			parent: options.parent ?? null,
			override: options.override ?? null
		})
	);
	const existing = await requestRecord(db, owner, options.requestKey);
	if (existing) {
		if (existing.request_hash !== requestHash)
			throw new AnalysisRequestConflict('同じリクエストキーに異なる分析が指定されています。');
		return { id: existing.id, status: existing.status, cached: true };
	}
	let snapshotHash: string;
	let context: MarketContext;
	if (options.parent) {
		const previous = await db
			.prepare(
				`SELECT s.hash, s.context_json FROM ai_market_runs AS r JOIN ai_input_snapshots AS s
			 ON s.hash = r.snapshot_hash WHERE r.owner = ? AND r.id = ?`
			)
			.bind(owner, options.parent)
			.first<{ hash: string; context_json: string }>();
		if (!previous) throw new AnalysisRequestConflict('元の分析が見つかりません。');
		snapshotHash = previous.hash;
		context = JSON.parse(previous.context_json);
	} else {
		const input = await buildMarketContext(db, env.HISTORY, request);
		context = input.context;
		if (options.expectedSession && context.session_date !== options.expectedSession)
			throw new AnalysisRequestConflict('対象取引日が更新されました。');
		const contextJson = JSON.stringify(context);
		const chartJson = JSON.stringify(input.charts);
		snapshotHash = await digest(contextJson + '\n' + chartJson);
		await db
			.prepare(
				`INSERT OR IGNORE INTO ai_input_snapshots
			 (hash, kind, subject, market, session, as_of, context_json, chart_json) VALUES (?,?,?,?,?,?,?,?)`
			)
			.bind(
				snapshotHash,
				context.kind,
				context.subjects.join(','),
				context.market,
				context.session_date,
				context.as_of,
				contextJson,
				chartJson
			)
			.run();
	}
	const readSettings = () =>
		db
			.prepare(
				`SELECT t.provider, m.model, t.max_output_tokens, t.upstream_provider, p.id AS price_id, p.rates_json
		 FROM ai_task_settings t JOIN ai_connections c ON c.provider=t.provider AND c.enabled=1
		 JOIN ai_models m ON m.provider=t.provider AND m.model=coalesce(?,t.model) AND m.available=1
		 LEFT JOIN ai_price_versions p ON p.id=(SELECT id FROM ai_price_versions WHERE provider=m.provider
		   AND model=m.model AND verified_at <= ?
		   AND (m.provider != 'openrouter' OR upstream_provider=t.upstream_provider)
		   ORDER BY verified_at DESC, id DESC LIMIT 1)
		 WHERE t.task=? AND t.enabled=1 AND t.provider='openrouter'`
			)
			.bind(options.override ?? null, now(), context.kind)
			.first<Settings>();
	let settings = await readSettings();
	if (
		settings?.upstream_provider === 'auto' &&
		!settings.price_id &&
		(await maySendMarketData(db, context.datasets, 'openrouter', 'auto')) &&
		(await resolveOpenRouterApiKey(db, env))
	) {
		try {
			const rates = await quoteOpenRouterModel(settings.model);
			await saveOpenRouterModelPrice(db, settings.model, rates).run();
			settings = await readSettings();
		} catch {
			// The existing blocked state covers a model whose price cannot be checked.
		}
	}
	const version =
		context.kind === 'market' || context.kind === 'sector' ? aggregatePromptVersion : promptVersion;
	const settingsJson = settings?.price_id
		? JSON.stringify({ ...settings, prompt_version: version, schema_version: '1.0' })
		: null;
	const errorCode = !settings?.price_id
		? 'model_or_price_unconfigured'
		: !(await maySendMarketData(
					db,
					context.datasets,
					settings.provider,
					settings.upstream_provider
			  ))
			? 'data_policy'
			: !(await resolveOpenRouterApiKey(db, env))
				? 'connection_unconfigured'
				: settings.provider === 'openrouter' && !settings.upstream_provider
					? 'route_unconfigured'
					: null;
	const id = crypto.randomUUID();
	const cache = await digest(
		JSON.stringify([snapshotHash, settingsJson, version, 'schema-1.0', options.force ? id : null])
	);
	if (!options.force && !errorCode) {
		const cached = await cachedRun(db, owner, cache);
		if (cached) return recordCacheHit(db, owner, options.requestKey, requestHash, cached.id);
	}
	const status = errorCode ? 'blocked' : 'queued';
	const at = now();
	const inserted = await db
		.prepare(
			`INSERT OR IGNORE INTO ai_market_runs
		 (id,snapshot_hash,owner,cache_key,request_key,request_hash,parent_id,settings_json,requested_at,completed_at,status,error_code)
		 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12
		 WHERE NOT EXISTS (SELECT 1 FROM ai_cached_request_keys WHERE owner=?3 AND request_key=?5)
		   AND (?11='blocked' OR NOT EXISTS (SELECT 1 FROM ai_market_runs
		     WHERE owner=?3 AND cache_key=?4 AND status IN ('queued','running','succeeded')))`
		)
		.bind(
			id,
			snapshotHash,
			owner,
			cache,
			options.requestKey,
			requestHash,
			options.parent ?? null,
			settingsJson,
			at,
			errorCode ? at : null,
			status,
			errorCode
		)
		.run();
	if (!inserted.meta.changes) {
		const duplicate = await requestRecord(db, owner, options.requestKey);
		if (duplicate && duplicate.request_hash !== requestHash)
			throw new AnalysisRequestConflict('同じリクエストキーに異なる分析が指定されています。');
		const result = duplicate ?? (await cachedRun(db, owner, cache));
		if (result) return recordCacheHit(db, owner, options.requestKey, requestHash, result.id);
		throw new AnalysisRequestConflict('分析が並行更新されました。状態を確認してください。');
	}
	return { id, status, cached: false };
}

function cachedRun(db: D1Database, owner: string, cache: string) {
	return db
		.prepare(
			`SELECT id,status FROM ai_market_runs WHERE owner=? AND cache_key=?
	 AND status IN ('queued','running','succeeded') ORDER BY requested_at DESC,id DESC LIMIT 1`
		)
		.bind(owner, cache)
		.first<{ id: string; status: string }>();
}

export async function executeAnalysis(env: AnalysisEnv, id: string, request?: typeof fetch) {
	const db = env.DB;
	const at = now();
	const run = await db
		.prepare(
			`UPDATE ai_market_runs SET status='running', lease_until=? WHERE id=? AND status='queued'
		 RETURNING id, owner, requested_at, snapshot_hash, settings_json, status, error_code`
		)
		.bind(new Date(Date.parse(at) + 90_000).toISOString(), id)
		.first<Run>();
	if (!run?.settings_json) return;
	const settings = JSON.parse(run.settings_json) as Settings;
	const fail = (status: 'failed' | 'blocked', code: string) =>
		db
			.prepare(
				`UPDATE ai_market_runs SET status=?, error_code=?, completed_at=?, lease_until=NULL WHERE id=? AND status='running'`
			)
			.bind(status, code, now(), id)
			.run();
	if (settings.provider !== 'openrouter')
		return void (await fail('blocked', 'connection_unconfigured'));
	const row = await db
		.prepare('SELECT context_json FROM ai_input_snapshots WHERE hash=?')
		.bind(run.snapshot_hash)
		.first<{ context_json: string }>();
	if (!row) return void (await fail('failed', 'missing_input'));
	const context = JSON.parse(row.context_json) as MarketContext;
	if (
		!(await maySendMarketData(db, context.datasets, settings.provider, settings.upstream_provider))
	)
		return void (await fail('blocked', 'data_policy'));
	const key = await resolveOpenRouterApiKey(db, env);
	const enabled = await db
		.prepare(
			`SELECT c.enabled FROM ai_connections c JOIN ai_task_settings t ON t.provider=c.provider
			 WHERE c.provider=? AND t.task=? AND t.enabled=1 AND t.upstream_provider IS ?`
		)
		.bind(settings.provider, context.kind, settings.upstream_provider)
		.first<number>('enabled');
	if (!enabled || !key || (settings.provider === 'openrouter' && !settings.upstream_provider))
		return void (await fail('blocked', 'connection_unconfigured'));
	const candidates = approvedInsights(context.evidence);
	if (!candidates.length) return void (await fail('blocked', 'insufficient_evidence'));
	const schema = analysisSelectionSchema(candidates);
	const selectionContext = { kind: context.kind, market: context.market, candidates };
	const rates = JSON.parse(settings.rates_json) as PriceRates;
	const inputBytes = new TextEncoder().encode(
		JSON.stringify(selectionContext) + analysisPrompt + JSON.stringify(schema)
	).length;
	if (inputBytes > 65_536) return void (await fail('blocked', 'context_limit'));
	const reserve = proposedBudget(rates, inputBytes + 1024, settings.max_output_tokens);
	if (reserve === null || reserve < 0) return void (await fail('blocked', 'price_unknown'));
	const holdId = crypto.randomUUID();
	const day = jstDate(at);
	const month = day.slice(0, 7);
	const [hold] = await db.batch([
		db
			.prepare(
				`INSERT INTO ai_budget_holds(id, run_id, day_jst, month_jst, amount_pico, state)
		 SELECT ?1,?2,?3,?4,?5,'reserved' FROM ai_budget_policy p WHERE p.id=1
		 AND ?5<=p.per_run_pico
		 AND ?5+coalesce((SELECT sum(amount_pico) FROM ai_budget_holds WHERE day_jst=?3 OR state='unknown'),0)<=p.daily_pico
		 AND ?5+coalesce((SELECT sum(amount_pico) FROM ai_budget_holds WHERE month_jst=?4 OR state='unknown'),0)<=p.monthly_pico
		 AND (SELECT count(*) FROM ai_budget_holds WHERE day_jst=?3)<p.daily_calls
		 AND (SELECT count(*) FROM ai_budget_holds WHERE state='reserved')<p.concurrent_calls`
			)
			.bind(holdId, id, day, month, reserve),
		db
			.prepare(
				`INSERT INTO ai_llm_calls(id,run_id,attempt_no,purpose,provider,model,requested_at,status,price_id,cost_basis)
		 SELECT ?1,?2,1,'analysis',?3,?4,?5,'sending',?6,'unknown'
		 WHERE EXISTS (SELECT 1 FROM ai_budget_holds WHERE id=?1)`
			)
			.bind(holdId, id, settings.provider, settings.model, at, settings.price_id)
	]);
	if (!hold?.meta.changes) return void (await fail('blocked', 'budget'));
	if (
		!(await maySendMarketData(db, context.datasets, settings.provider, settings.upstream_provider))
	) {
		await db.batch([
			db
				.prepare(
					"UPDATE ai_llm_calls SET status='not_sent',error_code='data_policy',completed_at=? WHERE id=?"
				)
				.bind(now(), holdId),
			db.prepare('DELETE FROM ai_budget_holds WHERE id=?').bind(holdId)
		]);
		return void (await fail('blocked', 'data_policy'));
	}

	let response: Awaited<ReturnType<typeof callLlm>>;
	try {
		response = await callLlm(
			{
				provider: settings.provider,
				apiKey: key,
				model: settings.model,
				prompt: analysisPrompt,
				context: selectionContext,
				schema,
				maxOutputTokens: settings.max_output_tokens,
				timeoutMs: 24_000,
				upstreamProvider: settings.upstream_provider ?? undefined,
				maxPrice:
					settings.provider === 'openrouter'
						? { prompt: Number(rates.input), completion: Number(rates.output), request: 0 }
						: undefined
			},
			request
		);
	} catch {
		const finished = now();
		await db.batch([
			db
				.prepare(
					"UPDATE ai_llm_calls SET status='failed',error_code='unknown_charge',completed_at=? WHERE id=?"
				)
				.bind(finished, holdId),
			db.prepare("UPDATE ai_budget_holds SET state='unknown' WHERE id=?").bind(holdId),
			db
				.prepare(
					"UPDATE ai_market_runs SET status='failed',error_code='unknown_charge',completed_at=?,lease_until=NULL WHERE id=?"
				)
				.bind(finished, id)
		]);
		return;
	}
	const completed = now();
	const cost = usageCost(settings.provider, response.usageNormalized, rates);
	let resultJson: string | null = null;
	let code: string | null = response.finishStatus === 'completed' ? null : response.finishStatus;
	if (!code && response.reportedModel !== settings.model) code = 'model_mismatch';
	if (
		!code &&
		settings.provider === 'openrouter' &&
		settings.upstream_provider !== 'auto' &&
		response.upstreamProvider?.toLowerCase() !== settings.upstream_provider?.toLowerCase()
	)
		code = 'route_mismatch';
	if (!code) {
		try {
			const parsed: unknown =
				typeof response.rawResult === 'string'
					? JSON.parse(response.rawResult)
					: response.rawResult;
			const rendered = renderAnalysisSelection(parsed, candidates, context.evidence);
			resultJson = JSON.stringify(validateAnalysisResult(rendered, context.evidence));
		} catch (cause) {
			code =
				cause instanceof AnalysisValidationError
					? cause.code
					: cause instanceof SyntaxError
						? 'validation_json'
						: 'validation';
		}
	}
	const finalize = [
		db
			.prepare(
				`UPDATE ai_llm_calls SET reported_model=?,request_id=?,response_id=?,upstream_provider=?,completed_at=?,latency_ms=?,
			 status=?,error_code=?,usage_json=?,cost_pico=?,cost_basis=? WHERE id=?`
			)
			.bind(
				response.reportedModel,
				response.requestId,
				response.responseId,
				response.upstreamProvider,
				completed,
				response.elapsedMs,
				response.finishStatus,
				code,
				JSON.stringify({ normalized: response.usageNormalized }),
				cost.amount,
				cost.basis,
				holdId
			),
		db
			.prepare('UPDATE ai_budget_holds SET state=?,amount_pico=? WHERE id=?')
			.bind(cost.amount === null ? 'unknown' : 'settled', cost.amount ?? reserve, holdId),
		db
			.prepare(
				'UPDATE ai_market_runs SET status=?,error_code=?,completed_at=?,lease_until=NULL WHERE id=?'
			)
			.bind(resultJson ? 'succeeded' : 'failed', code, completed, id)
	];
	if (resultJson)
		finalize.push(
			db
				.prepare(
					`INSERT INTO ai_market_results(run_id,result_json,schema_version,published_at) VALUES (?,?,'1.0',?)`
				)
				.bind(id, resultJson, completed)
		);
	await db.batch(finalize);
}

/** Interrupted sends remain unknown; they are never retransmitted automatically. */
export async function markExpiredRuns(db: D1Database, date = now()) {
	await db.batch([
		db
			.prepare(
				`UPDATE ai_budget_holds SET state='unknown' WHERE state='reserved' AND run_id IN
		 (SELECT id FROM ai_market_runs WHERE status='running' AND lease_until<=?)`
			)
			.bind(date),
		db
			.prepare(
				`UPDATE ai_llm_calls SET status='failed',error_code='unknown_charge',completed_at=? WHERE status='sending' AND run_id IN
		 (SELECT id FROM ai_market_runs WHERE status='running' AND lease_until<=?)`
			)
			.bind(date, date),
		db
			.prepare(
				`UPDATE ai_market_runs SET status='failed',error_code='unknown_charge',completed_at=?,lease_until=NULL
		 WHERE status='running' AND lease_until<=?`
			)
			.bind(date, date)
	]);
}

export async function findAnalysis(db: D1Database, owner: string, id: string) {
	const row = await db
		.prepare(
			`SELECT r.*,s.kind,s.subject,s.market,s.session,s.context_json,s.chart_json,x.result_json,x.published_at
		 FROM ai_market_runs r JOIN ai_input_snapshots s ON s.hash=r.snapshot_hash
		 LEFT JOIN ai_market_results x ON x.run_id=r.id WHERE r.owner=? AND r.id=?`
		)
		.bind(owner, id)
		.first<Run & InputRow & { result_json: string | null; published_at: string | null }>();
	if (!row) return null;
	const { results: calls } = await db
		.prepare(
			`SELECT provider,model,reported_model,purpose,status,error_code,requested_at,completed_at,latency_ms,
		   usage_json,cost_pico,cost_basis FROM ai_llm_calls WHERE run_id=? ORDER BY attempt_no`
		)
		.bind(id)
		.all();
	const previous = row.parent_id
		? await db
				.prepare(
					`SELECT r.id,r.status,json_extract(r.settings_json,'$.model') AS model,
			 json_extract(x.result_json,'$.headline.text') AS headline,
			 json_extract(x.result_json,'$.summary.text') AS summary
			 FROM ai_market_runs r LEFT JOIN ai_market_results x ON x.run_id=r.id
			 WHERE r.owner=? AND r.id=?`
				)
				.bind(owner, row.parent_id)
				.first()
		: null;
	return {
		id: row.id,
		status: row.status,
		error: row.error_code,
		createdAt: row.requested_at,
		publishedAt: row.published_at,
		context: JSON.parse(row.context_json) as MarketContext,
		chart: JSON.parse(row.chart_json),
		result: row.result_json ? (JSON.parse(row.result_json) as unknown) : null,
		calls,
		previous
	};
}
