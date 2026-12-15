import { jstDate, picoToUsd } from './costs.ts';

const groupColumns = {
	provider: 'c.provider',
	model: 'c.model',
	task: 's.kind',
	purpose: 'c.purpose',
	status: 'c.status'
} as const;
type Axis = keyof typeof groupColumns;
type Row = {
	bucket: string;
	axis: string;
	basis: string;
	calls: number;
	tokens: number | null;
	amount: number | null;
	unknown: number;
};

export async function readAiCosts(db: D1Database, params: URLSearchParams) {
	const today = jstDate(new Date().toISOString());
	const from = params.get('from') || today.slice(0, 7) + '-01';
	const to = params.get('to') || today;
	const pattern = /^\d{4}-\d{2}-\d{2}$/;
	if (
		![from, to].every(
			(day) =>
				pattern.test(day) &&
				Number.isFinite(Date.parse(day)) &&
				new Date(day).toISOString().slice(0, 10) === day
		) ||
		Date.parse(to) < Date.parse(from) ||
		Date.parse(to) - Date.parse(from) > 366 * 86_400_000
	)
		throw new RangeError('期間は1年以内で指定してください。');
	const axis = (params.get('groupBy') || 'provider') as Axis;
	if (!Object.hasOwn(groupColumns, axis)) throw new RangeError('集計軸を選んでください。');
	const period = params.get('period') === 'month' ? 'month' : 'day';
	const start = new Date(Date.parse(from) - 9 * 3_600_000).toISOString();
	const end = new Date(Date.parse(to) + 15 * 3_600_000).toISOString();
	const filters = [
		params.get('provider') || null,
		params.get('model') || null,
		params.get('task') || null,
		params.get('purpose') || null,
		params.get('status') || null
	] as const;
	const where = `WHERE c.requested_at>=?1 AND c.requested_at<?2 AND c.status!='not_sent'
		AND (?3 IS NULL OR c.provider=?3) AND (?4 IS NULL OR c.model=?4) AND (?5 IS NULL OR s.kind=?5)
		AND (?6 IS NULL OR c.purpose=?6) AND (?7 IS NULL OR c.status=?7)`;
	const fromTables = `FROM ai_llm_calls c JOIN ai_market_runs r ON r.id=c.run_id JOIN ai_input_snapshots s ON s.hash=r.snapshot_hash`;
	const [summary, ledger, budget] = await Promise.all([
		db
			.prepare(
				`SELECT substr(datetime(c.requested_at,'+9 hours'),1,${period === 'day' ? 10 : 7}) AS bucket,
			 ${groupColumns[axis]} AS axis,c.cost_basis AS basis,count(*) AS calls,sum(c.cost_pico) AS amount,
			 sum(json_extract(c.usage_json,'$.normalized.inputTotal') + json_extract(c.usage_json,'$.normalized.outputTotal')) AS tokens,
			 sum(CASE WHEN c.cost_pico IS NULL THEN 1 ELSE 0 END) AS unknown
			 ${fromTables} ${where} GROUP BY bucket,axis,basis ORDER BY bucket DESC,axis,basis`
			)
			.bind(start, end, ...filters)
			.all<Row>(),
		db
			.prepare(
				`SELECT c.id,c.run_id,c.requested_at,c.provider,c.model,s.kind,c.purpose,c.status,c.cost_pico,c.cost_basis,
			  json_extract(c.usage_json,'$.normalized') AS tokens
			 ${fromTables} ${where} ORDER BY c.requested_at DESC,c.id DESC LIMIT 500`
			)
			.bind(start, end, ...filters)
			.all<{
				id: string;
				run_id: string;
				requested_at: string;
				provider: string;
				model: string;
				kind: string;
				purpose: string;
				status: string;
				cost_pico: number | null;
				cost_basis: string;
				tokens: string | null;
			}>(),
		db
			.prepare('SELECT daily_pico, monthly_pico FROM ai_budget_policy WHERE id=1')
			.first<{ daily_pico: number; monthly_pico: number }>()
	]);
	const basis = summary.results.filter(({ amount }) => amount !== null);
	return {
		from,
		to,
		axis,
		period,
		filters: {
			provider: filters[0],
			model: filters[1],
			task: filters[2],
			purpose: filters[3],
			status: filters[4]
		},
		groups: summary.results.map((row) => ({ ...row, usd: picoToUsd(row.amount) })),
		ledger: ledger.results.map((row) => ({
			...row,
			usd: picoToUsd(row.cost_pico),
			tokens: row.tokens ? JSON.parse(row.tokens) : null
		})),
		knownUsd: basis.length
			? picoToUsd(basis.reduce((sum, row) => sum + (row.amount ?? 0), 0))
			: null,
		unknown: summary.results.reduce((sum, row) => sum + row.unknown, 0),
		callCount: summary.results.reduce((sum, row) => sum + row.calls, 0),
		budget: budget
			? { daily: picoToUsd(budget.daily_pico), monthly: picoToUsd(budget.monthly_pico) }
			: null
	};
}
