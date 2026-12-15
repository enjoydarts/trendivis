import { isProviderSession } from '@trendivis/providers';

export type UsBulkHistoryPrice = {
	close: number;
	volume: number;
	open?: number;
	high?: number;
	low?: number;
};

export type UsBulkHistoryBar = UsBulkHistoryPrice & {
	session: string;
	adjustedClose: null;
};

export type UsBulkHistory = {
	bars: UsBulkHistoryBar[];
	splits: { session: string; priceFactor: number }[];
};

export type UsBulkHistoryPlan = {
	anchor: string;
	status: 'running' | 'complete';
	createdAt: number;
};

const symbolPattern = /^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/;
const rowsPerStatement = 500;

function validateDate(value: string, label: string) {
	if (!isProviderSession(value)) throw new Error(`Invalid US bulk history ${label}`);
}

function validateSymbol(value: string) {
	if (!value || value.length > 16 || !symbolPattern.test(value))
		throw new Error('Invalid US bulk history symbol');
}

function validatePrice(symbol: string, price: UsBulkHistoryPrice) {
	validateSymbol(symbol);
	if (
		!price ||
		typeof price.close !== 'number' ||
		!Number.isFinite(price.close) ||
		price.close <= 0 ||
		typeof price.volume !== 'number' ||
		!Number.isSafeInteger(price.volume) ||
		price.volume < 0
	)
		throw new Error('Invalid US bulk history price');
	const ohlc = [price.open, price.high, price.low];
	if (ohlc.some((value) => value !== undefined)) {
		if (
			ohlc.some((value) => typeof value !== 'number' || !Number.isFinite(value)) ||
			price.open! <= 0 ||
			price.high! <= 0 ||
			price.low! <= 0 ||
			price.low! > Math.min(price.open!, price.close) ||
			price.high! < Math.max(price.open!, price.close)
		)
			throw new Error('Invalid US bulk history OHLC');
	}
}

/** Stages verified raw US daily bulk rows with a durable per-date checkpoint. */
export class UsBulkHistoryStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	/** Creates the bulk-history marker after the canonical universe job freezes its roster. */
	async ensurePlan(anchor: string): Promise<UsBulkHistoryPlan> {
		validateDate(anchor, 'anchor');
		await this.db
			.prepare(
				`INSERT OR IGNORE INTO insights_us_bulk_history_plans(anchor,status,created_at)
				SELECT ?,'running',? WHERE EXISTS (
					SELECT 1 FROM insights_us_universe_jobs WHERE session_date=?
				)`
			)
			.bind(anchor, Date.now(), anchor)
			.run();
		const plan = await this.getPlan(anchor);
		if (plan) return plan;
		if (await this.findActivePlan())
			throw new Error('Another US bulk history plan is already active');
		throw new Error('US universe job must exist before starting bulk history');
	}

	async getPlan(anchor: string): Promise<UsBulkHistoryPlan | null> {
		validateDate(anchor, 'anchor');
		return this.db
			.prepare(
				`SELECT anchor,status,created_at AS createdAt
				FROM insights_us_bulk_history_plans WHERE anchor=?`
			)
			.bind(anchor)
			.first<UsBulkHistoryPlan>();
	}

	async findActivePlan(): Promise<UsBulkHistoryPlan | null> {
		return this.db
			.prepare(
				`SELECT anchor,status,created_at AS createdAt
				FROM insights_us_bulk_history_plans WHERE status='running' LIMIT 1`
			)
			.first<UsBulkHistoryPlan>();
	}

	async completePlan(anchor: string): Promise<void> {
		validateDate(anchor, 'anchor');
		await this.db
			.prepare(
				`UPDATE insights_us_bulk_history_plans SET status='complete'
				WHERE anchor=? AND status='running'`
			)
			.bind(anchor)
			.run();
	}

	/** Returns the first requested session that has not been atomically saved. */
	async nextPendingDate(anchor: string, dates: string[]): Promise<string | null> {
		validateDate(anchor, 'anchor');
		const seen = new Set<string>();
		for (const date of dates) {
			validateDate(date, 'session');
			if (seen.has(date)) throw new Error('Duplicate US bulk history session');
			seen.add(date);
		}
		if (!dates.length) return null;
		const row = await this.db
			.prepare(
				`WITH requested AS (
					SELECT CAST(key AS INTEGER) AS ordinal, value AS session_date FROM json_each(?)
				)
				SELECT requested.session_date AS sessionDate FROM requested
				LEFT JOIN insights_us_bulk_history_days AS saved
					ON saved.anchor=? AND saved.session_date=requested.session_date
				WHERE saved.session_date IS NULL
				ORDER BY requested.ordinal LIMIT 1`
			)
			.bind(JSON.stringify(dates), anchor)
			.first<{ sessionDate: string }>();
		return row?.sessionDate ?? null;
	}

	/**
	 * Saves one complete date in a single D1 batch. The day marker and all raw
	 * OHLCV/split rows commit together, so retries cannot mistake a partial day
	 * for a finished checkpoint.
	 */
	async saveDay(
		anchor: string,
		date: string,
		prices: Map<string, UsBulkHistoryPrice>,
		splits: Map<string, number>
	): Promise<void> {
		validateDate(anchor, 'anchor');
		validateDate(date, 'session');
		const priceRows = [...prices.entries()].sort(([a], [b]) => a.localeCompare(b));
		const splitRows = [...splits.entries()].sort(([a], [b]) => a.localeCompare(b));
		for (const [symbol, price] of priceRows) {
			validatePrice(symbol, price);
		}
		for (const [symbol, priceFactor] of splitRows) {
			validateSymbol(symbol);
			if (typeof priceFactor !== 'number' || !Number.isFinite(priceFactor) || priceFactor <= 0)
				throw new Error('Invalid US bulk history split');
		}

		const writeToken = crypto.randomUUID();
		// Create the checkpoint first so the staged child rows satisfy their
		// foreign keys in this atomic batch. First writer owns the immutable day.
		const statements: D1PreparedStatement[] = [
			this.db
				.prepare(
					`INSERT INTO insights_us_bulk_history_days
					(anchor,session_date,price_count,split_count,completed_at,write_token)
					VALUES (?,?,?,?,?,?) ON CONFLICT(anchor,session_date) DO NOTHING`
				)
				.bind(anchor, date, priceRows.length, splitRows.length, Date.now(), writeToken)
		];
		for (let start = 0; start < priceRows.length; start += rowsPerStatement) {
			const chunk = priceRows
				.slice(start, start + rowsPerStatement)
				.map(([symbol, price]) => [
					symbol,
					price.close,
					price.volume,
					price.open ?? null,
					price.high ?? null,
					price.low ?? null
				]);
			statements.push(
				this.db
					.prepare(
						`INSERT INTO insights_us_bulk_history_prices
						(anchor,session_date,symbol,close,volume,open,high,low)
						SELECT ?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),
						json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]'),
						json_extract(value,'$[5]') FROM json_each(?)
						WHERE EXISTS (SELECT 1 FROM insights_us_bulk_history_days
						WHERE anchor=? AND session_date=? AND write_token=?)
						ON CONFLICT(anchor,session_date,symbol) DO NOTHING`
					)
					.bind(anchor, date, JSON.stringify(chunk), anchor, date, writeToken)
			);
		}
		if (splitRows.length) {
			const compact = splitRows.map(([symbol, priceFactor]) => [symbol, priceFactor]);
			statements.push(
				this.db
					.prepare(
						`INSERT INTO insights_us_bulk_history_splits(anchor,session_date,symbol,price_factor)
						SELECT ?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)
						WHERE EXISTS (SELECT 1 FROM insights_us_bulk_history_days
						WHERE anchor=? AND session_date=? AND write_token=?)
						ON CONFLICT(anchor,session_date,symbol) DO NOTHING`
					)
					.bind(anchor, date, JSON.stringify(compact), anchor, date, writeToken)
			);
		}
		await this.db.batch(statements);
		// If another writer committed the same date first, its checkpoint remains
		// authoritative and this call has not changed any staged rows.
		const checkpoint = await this.db
			.prepare(
				`SELECT write_token AS writeToken FROM insights_us_bulk_history_days
				WHERE anchor=? AND session_date=?`
			)
			.bind(anchor, date)
			.first<{ writeToken: string }>();
		if (checkpoint?.writeToken !== writeToken) return;
	}

	/** Reads one symbol's raw bars and split events for this bootstrap anchor. */
	async readSymbol(anchor: string, symbol: string): Promise<UsBulkHistory> {
		validateDate(anchor, 'anchor');
		validateSymbol(symbol);
		const [bars, splits] = await Promise.all([
			this.db
				.prepare(
					`SELECT session_date AS session,close,volume,open,high,low
					FROM insights_us_bulk_history_prices
					WHERE anchor=? AND symbol=? ORDER BY session_date`
				)
				.bind(anchor, symbol)
				.all<Omit<UsBulkHistoryBar, 'adjustedClose'>>(),
			this.db
				.prepare(
					`SELECT session_date AS session,price_factor AS priceFactor
					FROM insights_us_bulk_history_splits
					WHERE anchor=? AND symbol=? ORDER BY session_date`
				)
				.bind(anchor, symbol)
				.all<{ session: string; priceFactor: number }>()
		]);
		return {
			bars: bars.results.map((bar) => {
				const { open, high, low, ...base } = bar;
				return {
					...base,
					adjustedClose: null,
					...(typeof open === 'number' && typeof high === 'number' && typeof low === 'number'
						? { open, high, low }
						: {})
				};
			}),
			splits: splits.results
		};
	}
}
