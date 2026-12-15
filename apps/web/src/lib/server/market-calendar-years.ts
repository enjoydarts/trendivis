import type { Market } from '@trendivis/contracts';
import {
	exchangeCalendarCoverage,
	fetchJquantsCalendarYear,
	fetchNyseCalendarYear,
	type ExchangeCalendarYear,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { MarketBudget, marketBudgetLimits, type MarketBudgetConfig } from './market-budget.ts';
import { loadMarketVaultKey, MarketVault } from './market-vault.ts';

type CalendarEnv = MarketBudgetConfig & { DB: D1Database; MARKET_DATA_VAULT_KEY?: string };
type StoredCalendar = Pick<ExchangeCalendarYear, 'holidays' | 'earlyCloses'>;
const day = 86_400_000;

export async function readExchangeCalendarYears(db: D1Database): Promise<ExchangeCalendarYears> {
	const { results } = await db
		.prepare(
			'SELECT market, year, calendar_json FROM exchange_calendar_years WHERE calendar_json IS NOT NULL ORDER BY market, year'
		)
		.all<{ market: Market; year: number; calendar_json: string }>();
	const years: Record<Market, ExchangeCalendarYear[]> = { JP: [], US: [] };
	for (const { market, year, calendar_json } of results) {
		const calendar = JSON.parse(calendar_json) as StoredCalendar;
		years[market].push({ year, ...calendar });
	}
	return years;
}

export async function refreshExchangeCalendars(
	env: CalendarEnv,
	markets: readonly Market[],
	now: number,
	request: typeof fetch = fetch
): Promise<void> {
	const date = new Date(now);
	const current = date.getUTCFullYear();
	const december = date.getUTCMonth() === 11;
	const years = await readExchangeCalendarYears(env.DB);
	await Promise.all(
		markets.map(async (market) => {
			const bundledEnd = Number(exchangeCalendarCoverage(market).to.slice(0, 4));
			const candidates = december ? [current, current + 1] : [current];
			for (const year of candidates) {
				const alreadyStored = years[market]?.some((record) => record.year === year);
				if (year === current && year <= bundledEnd && !alreadyStored) continue;
				await refreshYear(env, market, year, now, year > current ? 7 * day : 30 * day, request);
			}
		})
	);
}

async function refreshYear(
	env: CalendarEnv,
	market: Market,
	year: number,
	now: number,
	freshness: number,
	request: typeof fetch
): Promise<void> {
	const claim = await env.DB.prepare(
		`INSERT INTO exchange_calendar_years (market,year,attempted_at)
		VALUES (?1,?2,?3)
		ON CONFLICT (market,year) DO UPDATE SET attempted_at=excluded.attempted_at
		WHERE exchange_calendar_years.attempted_at <= ?4
		AND (exchange_calendar_years.fetched_at IS NULL OR exchange_calendar_years.fetched_at <= ?5)
		RETURNING year`
	)
		.bind(market, year, now, now - day, now - freshness)
		.first<number>('year');
	if (!claim) return;
	try {
		const calendar =
			market === 'JP'
				? await loadJpYear(env, year, request)
				: await fetchNyseCalendarYear(year, request);
		if (!calendar) return;
		exchangeCalendarCoverage(market, { [market]: [{ year, ...calendar }] });
		await env.DB.prepare(
			`UPDATE exchange_calendar_years SET calendar_json=?,fetched_at=?
			WHERE market=? AND year=? AND attempted_at=?`
		)
			.bind(JSON.stringify(calendar), now, market, year, now)
			.run();
	} catch {
		console.warn(`Could not refresh ${market} exchange calendar for ${year}`);
	}
}

async function loadJpYear(env: CalendarEnv, year: number, request: typeof fetch) {
	const key = await loadMarketVaultKey(env.MARKET_DATA_VAULT_KEY);
	const apiKey = key ? await new MarketVault(env.DB, key).read('jquants') : null;
	if (!apiKey) return null;
	const budget = new MarketBudget(env.DB, marketBudgetLimits(env), { requirePolicy: true });
	return fetchJquantsCalendarYear(year, apiKey, async (input, init) => {
		const reservation = await budget.reserve('jquants', 1);
		if (!reservation) throw new Error('J-Quants calendar request budget is exhausted');
		try {
			return await request(input, init);
		} finally {
			await budget.settle(reservation, 1);
		}
	});
}
