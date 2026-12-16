import {
	immediateReads,
	immediateWrites,
	notifyD1Alert,
	type D1EmailBindings
} from './d1-email.ts';

type Totals = {
	rowsRead: number;
	rowsWritten: number;
	durationMs: number;
	executions: number;
	missingMeta: number;
};

type Binding = D1EmailBindings & { DB: D1Database; D1_USAGE?: AnalyticsEngineDataset };
const million = 1_000_000;

// Only bounded operation names are exported. SQL, credentials and bound values stay local.
function operationFor(sql: string) {
	if (/^WITH claimed AS MATERIALIZED/i.test(sql.trimStart())) return 'us.completeBatch';
	if (/^WITH progress AS MATERIALIZED/i.test(sql.trimStart())) return 'us.progress';
	if (
		/^WITH next AS MATERIALIZED/i.test(sql.trimStart()) &&
		sql.includes('insights_us_universe_jobs')
	)
		return 'us.refresh';
	if (sql.includes('insights_us_bulk_history_days') && sql.includes('WITH requested'))
		return 'us.pendingDate';
	if (/UPDATE insights_us_universe_symbols SET status='active'/i.test(sql)) return 'us.claim';
	const table = /\b(?:FROM|INTO|UPDATE)\s+([a-z_][a-z_0-9]*)/i.exec(sql)?.[1];
	const verb = /^\s*(SELECT|UPDATE|INSERT|DELETE|WITH|REPLACE)\b/i.exec(sql)?.[1];
	return (verb && table ? `${verb}.${table}` : 'other').toLowerCase();
}

export function createD1Usage(
	database: D1Database,
	dataset: AnalyticsEngineDataset,
	workload: string,
	onAlert?: (alert: Parameters<typeof notifyD1Alert>[1]) => void
) {
	const totals = new Map<string, Totals>();
	const statements = new WeakMap<
		D1PreparedStatement,
		{ native: D1PreparedStatement; operation: string }
	>();
	let finished = false;
	let sent = 0;
	let backfill = false;

	function observe(operation: string, meta?: Partial<D1Meta>, count = 1) {
		if (
			operation === 'us.pendingDate' ||
			operation.endsWith('.insights_us_bulk_history_days') ||
			operation.endsWith('.insights_us_bulk_history_prices')
		)
			backfill = true;
		const stats = totals.get(operation) ?? {
			rowsRead: 0,
			rowsWritten: 0,
			durationMs: 0,
			executions: 0,
			missingMeta: 0
		};
		stats.executions += count;
		stats.rowsRead += meta?.rows_read ?? 0;
		stats.rowsWritten += meta?.rows_written ?? 0;
		stats.durationMs += meta?.timings?.sql_duration_ms ?? meta?.duration ?? 0;
		if (meta?.rows_read === undefined || meta.rows_written === undefined)
			stats.missingMeta += count;
		totals.set(operation, stats);
		// A waitUntil task can finish after the response.
		if (finished) flush();
	}

	function flush() {
		finished = true;
		const scope = backfill ? 'backfill.us' : workload;
		for (const [operation, stats] of totals) {
			const { rowsRead, rowsWritten, durationMs, executions, missingMeta } = stats;
			if (rowsRead >= immediateReads || rowsWritten >= immediateWrites) {
				console.warn({ event: 'd1_usage_alert', workload: scope, operation, ...stats });
				onAlert?.({ workload: scope, operation, rowsRead, rowsWritten });
			}
			// Keep monitoring failures outside the application's retry path.
			if (sent >= 250) continue;
			try {
				sent++;
				dataset.writeDataPoint({
					indexes: [scope],
					blobs: [scope, operation],
					doubles: [
						rowsRead,
						rowsWritten,
						durationMs,
						executions,
						missingMeta,
						(rowsRead * 0.001 + rowsWritten) / million
					]
				});
			} catch {
				console.warn({ event: 'd1_usage_unavailable', workload: scope });
				sent = 250;
			}
		}
		totals.clear();
	}

	function wrap(native: D1PreparedStatement, operation: string): D1PreparedStatement {
		async function execute<T>(method: 'all' | 'run') {
			try {
				const result = await native[method]<T>();
				observe(operation, result.meta);
				return result;
			} catch (error) {
				observe(operation);
				throw error;
			}
		}
		const statement: D1PreparedStatement = {
			bind: (...values) => wrap(native.bind(...values), operation),
			all: () => execute('all'),
			run: () => execute('run'),
			async first<T>(column?: string): Promise<T | null> {
				// D1 first() uses the same SQL but discards its response metadata.
				const { results } = await execute<Record<string, unknown>>('all');
				const row = results[0];
				if (!row) return null;
				if (column === undefined) return row as T;
				if (!Object.hasOwn(row, column))
					throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
				return row[column] as T;
			},
			raw: ((options?: { columnNames: true }) =>
				(options ? native.raw(options) : native.raw()).finally(() =>
					observe(operation)
				)) as D1PreparedStatement['raw']
		};
		statements.set(statement, { native, operation });
		return statement;
	}

	function prepareAndBatch(source: D1Database | D1DatabaseSession) {
		return {
			prepare: (sql: string) => wrap(source.prepare(sql), operationFor(sql)),
			async batch<T>(input: D1PreparedStatement[]) {
				const batch = input.map(
					(statement) => statements.get(statement) ?? { native: statement, operation: 'other' }
				);
				try {
					const results = await source.batch<T>(batch.map(({ native }) => native));
					results.forEach((result, index) => observe(batch[index]!.operation, result.meta));
					return results;
				} catch (error) {
					observe('batch.failed');
					throw error;
				}
			}
		};
	}

	const db: D1Database = {
		...prepareAndBatch(database),
		async exec(sql) {
			const result = await database.exec(sql);
			observe('exec', { duration: result.duration }, result.count);
			return result;
		},
		withSession(constraint) {
			const session = database.withSession(constraint);
			return { ...prepareAndBatch(session), getBookmark: () => session.getBookmark() };
		},
		dump: () => database.dump()
	};
	return { db, flush };
}

export async function withD1Usage<E extends Binding, T>(
	env: E,
	workload: string,
	run: (bindings: E) => Promise<T>,
	execution?: Pick<ExecutionContext, 'waitUntil'>
) {
	if (!env.D1_USAGE) return run(env);
	const pending: Promise<void>[] = [];
	const usage = createD1Usage(env.DB, env.D1_USAGE, workload, (alert) => {
		const delivery = notifyD1Alert(env, alert).catch(() =>
			console.warn({ event: 'd1_email_failed' })
		);
		if (execution) execution.waitUntil(delivery);
		else pending.push(delivery);
	});
	try {
		return await run({ ...env, DB: usage.db });
	} finally {
		usage.flush();
		if (pending.length) await Promise.allSettled(pending);
	}
}
