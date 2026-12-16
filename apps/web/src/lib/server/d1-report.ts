export type D1UsageRow = {
	day: string;
	workload: string | null;
	operation: string | null;
	rows_read: string | number;
	rows_written: string | number;
	duration_ms: string | number;
	executions: string | number;
	unknown_metadata: string | number;
	missing_sample_weight: string | number;
};
export type D1ReportOptions = {
	readPrice?: number;
	writePrice?: number;
	readAllowance?: number;
	writeAllowance?: number;
	readAlert?: number;
	writeAlert?: number;
	growthAlert?: number;
};
export type D1OperationTotals = {
	workload: string | null;
	operation: string | null;
	rowsRead: number;
	rowsWritten: number;
	durationMs: number;
	executions: number;
	grossCostUsd: number;
};
export type D1PeriodTotals = {
	rowsRead: number;
	rowsWritten: number;
	durationMs: number;
	executions: number;
	grossCostUsd: number;
	operations: D1OperationTotals[];
};
export type D1Report = {
	daily: (D1PeriodTotals & { day: string; readGrowth: number | null; alert: boolean })[];
	monthly: (D1PeriodTotals & { month: string; allowanceCostUsd: number })[];
	periodTotals: Omit<D1PeriodTotals, 'grossCostUsd' | 'operations'>;
	unknownCoverage: { rows: number; sampleWeightMissing: number; metadata: number };
	anomaly: boolean;
	dayOverDay: { rowsReadChange: number; rowsWrittenChange: number } | null;
};
export type D1UsageQueryOptions = {
	from: string;
	until?: string;
	dataset?: string;
	workload?: string;
};

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
export function buildUsageSql({
	from,
	until,
	dataset = 'trendivis_d1_usage',
	workload
}: D1UsageQueryOptions): string {
	if (!datePattern.test(from)) throw new Error('--from must be YYYY-MM-DD UTC');
	if (until !== undefined && !datePattern.test(until))
		throw new Error('--until must be YYYY-MM-DD UTC');
	if (until !== undefined && until <= from) throw new Error('--until must be after --from');
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dataset)) throw new Error('Invalid dataset identifier');
	if (workload !== undefined && !/^[a-zA-Z0-9_.-]{1,128}$/.test(workload))
		throw new Error('Invalid workload');
	const workloadFilter = workload ? ` AND blob1 = '${workload}'` : '';
	const endFilter = until ? ` AND timestamp < toDateTime('${until} 00:00:00', 'Etc/UTC')` : '';
	return `SELECT formatDateTime(timestamp, '%Y-%m-%d', 'Etc/UTC') AS day,
 blob1 AS workload, blob2 AS operation,
 sum(double1 * _sample_interval) AS rows_read,
 sum(double2 * _sample_interval) AS rows_written,
 sum(double3 * _sample_interval) AS duration_ms,
 sum(double4 * _sample_interval) AS executions,
 sum(double5 * _sample_interval) AS unknown_metadata,
 countIf(_sample_interval <= 0) AS missing_sample_weight
FROM ${dataset}
WHERE timestamp >= toDateTime('${from} 00:00:00', 'Etc/UTC')${endFilter}${workloadFilter}
GROUP BY day, workload, operation ORDER BY day, workload, operation FORMAT JSON`;
}

function parseNumber(value: unknown, field: string): number {
	if (
		(typeof value !== 'string' && typeof value !== 'number') ||
		(typeof value === 'string' && !value.trim())
	)
		throw new Error(`Analytics Engine response is missing or invalid ${field}`);
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) throw new Error(`Analytics Engine returned invalid ${field}`);
	return parsed;
}
function isUsageRow(value: unknown): value is D1UsageRow {
	if (!value || typeof value !== 'object') return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.day === 'string' &&
		datePattern.test(row.day.slice(0, 10)) &&
		(row.workload === null || typeof row.workload === 'string') &&
		(row.operation === null || typeof row.operation === 'string') &&
		[
			'rows_read',
			'rows_written',
			'duration_ms',
			'executions',
			'unknown_metadata',
			'missing_sample_weight'
		].every(
			(key) =>
				(typeof row[key] === 'string' || typeof row[key] === 'number') &&
				Number.isFinite(Number(row[key]))
		)
	);
}
export function summarize(rows: readonly unknown[], options: D1ReportOptions = {}): D1Report {
	const {
		readPrice = 0.001,
		writePrice = 1,
		readAllowance = 0,
		writeAllowance = 0,
		readAlert = 1_000_000_000,
		writeAlert = 5_000_000,
		growthAlert = 2
	} = options;
	if (
		[readPrice, writePrice, readAllowance, writeAllowance, readAlert, writeAlert, growthAlert].some(
			(value) => !Number.isFinite(value) || value < 0
		)
	)
		throw new Error('Invalid D1 report option');
	const gross = (reads: number, writes: number) => (reads * readPrice + writes * writePrice) / 1e6;
	const daily = new Map<string, Map<string, D1OperationTotals>>(),
		monthly = new Map<string, Map<string, D1OperationTotals>>();
	const unknownCoverage = { rows: 0, sampleWeightMissing: 0, metadata: 0 };
	for (const input of rows) {
		if (!isUsageRow(input)) throw new Error('Analytics Engine returned a malformed usage row');
		const day = input.day.slice(0, 10),
			month = `${day.slice(0, 7)}-01`;
		const values = {
			rowsRead: parseNumber(input.rows_read, 'rows_read'),
			rowsWritten: parseNumber(input.rows_written, 'rows_written'),
			durationMs: parseNumber(input.duration_ms, 'duration_ms'),
			executions: parseNumber(input.executions, 'executions'),
			unknown: parseNumber(input.unknown_metadata, 'unknown_metadata'),
			missing: parseNumber(input.missing_sample_weight, 'missing_sample_weight')
		};
		unknownCoverage.rows += values.executions;
		unknownCoverage.metadata += values.unknown;
		unknownCoverage.sampleWeightMissing += values.missing;
		const identity = `${input.workload ?? 'unknown'}\u0000${input.operation ?? 'unknown'}`;
		for (const [periodKey, period] of [
			[day, daily],
			[month, monthly]
		] as const) {
			let operations = period.get(periodKey);
			if (!operations) period.set(periodKey, (operations = new Map()));
			let op = operations.get(identity);
			if (!op)
				operations.set(
					identity,
					(op = {
						workload: input.workload,
						operation: input.operation,
						rowsRead: 0,
						rowsWritten: 0,
						durationMs: 0,
						executions: 0,
						grossCostUsd: 0
					})
				);
			op.rowsRead += values.rowsRead;
			op.rowsWritten += values.rowsWritten;
			op.durationMs += values.durationMs;
			op.executions += values.executions;
			op.grossCostUsd = gross(op.rowsRead, op.rowsWritten);
		}
	}
	const aggregate = (period: Map<string, Map<string, D1OperationTotals>>) =>
		[...period]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, ops]) => {
				const operations = [...ops.values()],
					totals = operations.reduce(
						(sum, op) => ({
							rowsRead: sum.rowsRead + op.rowsRead,
							rowsWritten: sum.rowsWritten + op.rowsWritten,
							durationMs: sum.durationMs + op.durationMs,
							executions: sum.executions + op.executions
						}),
						{ rowsRead: 0, rowsWritten: 0, durationMs: 0, executions: 0 }
					);
				return {
					key,
					...totals,
					grossCostUsd: gross(totals.rowsRead, totals.rowsWritten),
					operations
				};
			});
	const dailyRows = aggregate(daily).map(({ key: day, ...totals }) => ({
		day,
		...totals,
		readGrowth: null as number | null,
		alert: false
	}));
	for (let i = 0; i < dailyRows.length; i++) {
		const row = dailyRows[i]!,
			prev = dailyRows[i - 1];
		const adjacent =
			prev && Date.parse(`${row.day}T00:00:00Z`) - Date.parse(`${prev.day}T00:00:00Z`) === 86400000;
		row.readGrowth = adjacent && prev.rowsRead ? row.rowsRead / prev.rowsRead : null;
		row.alert =
			row.rowsRead >= readAlert ||
			row.rowsWritten >= writeAlert ||
			(row.readGrowth !== null && row.readGrowth >= growthAlert);
	}
	const monthlyRows = aggregate(monthly).map(({ key: month, ...totals }) => ({
		...totals,
		month,
		allowanceCostUsd:
			(Math.max(0, totals.rowsRead - readAllowance) * readPrice +
				Math.max(0, totals.rowsWritten - writeAllowance) * writePrice) /
			1e6
	}));
	const periodTotals = dailyRows.reduce(
		(sum, row) => ({
			rowsRead: sum.rowsRead + row.rowsRead,
			rowsWritten: sum.rowsWritten + row.rowsWritten,
			durationMs: sum.durationMs + row.durationMs,
			executions: sum.executions + row.executions
		}),
		{ rowsRead: 0, rowsWritten: 0, durationMs: 0, executions: 0 }
	);
	const last = dailyRows.at(-1),
		prev = dailyRows.at(-2),
		adjacent =
			last &&
			prev &&
			Date.parse(`${last.day}T00:00:00Z`) - Date.parse(`${prev.day}T00:00:00Z`) === 86400000;
	return {
		daily: dailyRows,
		monthly: monthlyRows,
		periodTotals,
		unknownCoverage,
		anomaly: dailyRows.some(({ alert }) => alert),
		dayOverDay: adjacent
			? {
					rowsReadChange: last.rowsRead - prev.rowsRead,
					rowsWrittenChange: last.rowsWritten - prev.rowsWritten
				}
			: null
	};
}
