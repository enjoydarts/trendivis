import { dailyScreenMetrics } from './daily-screen-metrics.ts';
import type { InsightsCompany, InsightsSnapshot } from '@trendivis/contracts';
import { adjustInsightsCloses, insightsPriceWindow } from '@trendivis/core';
import {
	exchangeSessions,
	isProviderSession,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { sha256 } from '../v03/artifacts.ts';

export class UsInsightsImportError extends Error {}

function reject(message: string): never {
	throw new UsInsightsImportError(message);
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) reject('Expected an object');
	return value as Record<string, unknown>;
}

function records(value: unknown, max: number) {
	if (!Array.isArray(value) || value.length > max) reject('Invalid or oversized list');
	return value as unknown[];
}

function identifier(value: unknown) {
	if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value))
		reject('Use a stable security or revision ID');
	return value;
}

function day(value: unknown) {
	if (!isProviderSession(value)) reject('Use a valid ISO calendar date');
	return value;
}

function timestamp(value: unknown) {
	if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
		reject('Use a UTC observation timestamp');
	const time = Date.parse(value);
	if (!Number.isFinite(time)) reject('Invalid observation timestamp');
	const canonical = new Date(time).toISOString();
	if (canonical !== (value.length === 20 ? value.replace('Z', '.000Z') : value))
		reject('Invalid observation timestamp');
	return canonical;
}

function positive(value: unknown) {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function fxFor(value: unknown, cutoff: string, session: string): InsightsSnapshot['fx'] {
	if (value === undefined || value === null) return null;
	const fx = object(value);
	const date = day(fx.date);
	const observed = timestamp(fx.observedAt);
	if (
		fx.pair !== 'USDJPY' ||
		typeof fx.rate !== 'number' ||
		!positive(fx.rate) ||
		date > session ||
		observed > cutoff ||
		observed.slice(0, 10) < date
	)
		return null;
	return { date, rate: fx.rate, revisionId: identifier(fx.revisionId) };
}

/**
 * Compile an owner-supplied, date-stamped USD cash-equity capture. Verification covers
 * its representation and exchange calendar. Coverage remains the supplied roster.
 */
export async function buildUsInsightsSnapshot(
	input: unknown,
	now = Date.now(),
	{
		scope = 'imported',
		calendarYears,
		benchmark
	}: {
		scope?: 'imported' | 'full';
		calendarYears?: ExchangeCalendarYears;
		benchmark?: InsightsSnapshot['benchmark'];
	} = {}
): Promise<InsightsSnapshot> {
	const archive = object(input);
	if (archive.version !== 1) reject('Unsupported US capture version');
	const session = day(archive.session);
	const from = day(archive.historyFrom);
	const cutoff = timestamp(archive.cutoff);
	const schedule = exchangeSessions('US', from, session, calendarYears);
	if (
		!schedule ||
		schedule.length === 0 ||
		schedule.length > 65 ||
		schedule.at(-1)?.date !== session
	)
		reject('Choose a US trading day with up to 65 covered trading sessions');
	if (cutoff < schedule.at(-1)!.closesAt || Date.parse(cutoff) > now)
		reject('The capture must be observed after the session closes');
	const dates = new Set(schedule.map(({ date }) => date));
	const rosterLimit = scope === 'full' ? 16_000 : 8_000;
	const listings = new Map<string, InsightsCompany>();
	const securities = new Set<string>();
	for (const inputCompany of records(archive.listings, rosterLimit)) {
		const listing = object(inputCompany);
		if (
			listing.currency !== 'USD' ||
			listing.product !== 'common_stock' ||
			(listing.venue !== 'NYSE' && listing.venue !== 'Nasdaq')
		)
			continue;
		const securityId = identifier(listing.securityId);
		const code = identifier(listing.symbol);
		const name = listing.name;
		if (typeof name !== 'string' || !name.trim() || name.length > 200)
			reject('Invalid company name');
		const symbolKey = `${listing.venue}:${code.toUpperCase()}`;
		if (listings.has(securityId) || securities.has(symbolKey))
			reject('Duplicate active US security');
		securities.add(symbolKey);
		const sector =
			typeof listing.sic === 'string' && /^\d{4}$/.test(listing.sic) ? listing.sic : null;
		const high52Week = scope === 'full' ? listing.high52Week : undefined;
		if (high52Week !== undefined && high52Week !== null && !positive(high52Week))
			reject('Invalid 52-week high');
		listings.set(securityId, {
			id: `us:${securityId}`,
			issuerId: listing.issuerId === undefined ? undefined : identifier(listing.issuerId),
			code,
			name: name.trim(),
			venue: listing.venue,
			sector,
			sectorName: null,
			close: null,
			previousAdjustedClose: null,
			dividendPerShare: null,
			revenue: null,
			previousRevenue: null,
			operatingProfit: null,
			previousOperatingProfit: null,
			equityRatio: null,
			peerEquity: null,
			per: null,
			peerPer: null,
			average25: null,
			priorAverage25: null,
			high52Week: (high52Week as number | null | undefined) ?? null,
			chart: []
		});
	}

	if (!listings.size) reject('No eligible US common stocks in the capture');
	const series = new Set<string>();
	for (const inputSeries of records(archive.prices, rosterLimit)) {
		const row = object(inputSeries);
		const securityId = identifier(row.securityId);
		const listing = listings.get(securityId);
		if (!listing) continue;
		if (series.has(securityId)) reject('Duplicate price history');
		series.add(securityId);
		const closes = new Map<string, number | null>();
		const volumes = new Map<string, number | null>();
		for (const quote of records(row.bars, 65)) {
			if (!Array.isArray(quote) || quote.length !== 3)
				reject('Expected [session, raw close, traded volume]');
			const date = day(quote[0]);
			if (!dates.has(date) || closes.has(date)) reject('Unexpected or duplicate price date');
			const close = quote[1] as unknown;
			const volume = quote[2] as unknown;
			if (
				(close !== null && !positive(close)) ||
				(volume !== null && (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0))
			)
				reject('Invalid unadjusted price or volume');
			closes.set(date, positive(volume) ? (close as number | null) : null);
			volumes.set(date, positive(volume) ? (volume as number) : null);
		}
		const raw = schedule.map(({ date }) => ({ date, close: closes.get(date) ?? null }));
		const splitCoverage = row.splitsFrom === undefined ? undefined : day(row.splitsFrom);
		const covered = splitCoverage !== undefined && splitCoverage <= session;
		const splitDates = new Set<string>();
		const splits = records(row.splits ?? [], 65).map((value) => {
			const split = object(value);
			const date = day(split.session);
			if (
				!dates.has(date) ||
				splitDates.has(date) ||
				!covered ||
				date < splitCoverage ||
				typeof split.priceFactor !== 'number' ||
				!positive(split.priceFactor)
			)
				reject('Unverified or duplicate split event');
			splitDates.add(date);
			return { session: date, priceFactor: split.priceFactor };
		});
		const volumeWindowStart = schedule.at(-30)?.date;
		const chart = adjustInsightsCloses(
			raw.map((point) =>
				point.date !== session && (!covered || point.date < splitCoverage)
					? { ...point, close: null }
					: point
			),
			splits,
			session
		);
		const close = closes.get(session) ?? null;
		const high52Week =
			listing.high52Week != null && close !== null && listing.high52Week >= close
				? listing.high52Week
				: null;
		Object.assign(listing, {
			chart,
			close,
			high52Week,
			...insightsPriceWindow(chart),
			...dailyScreenMetrics(
				chart,
				covered &&
					volumeWindowStart &&
					splitCoverage <= volumeWindowStart &&
					!splits.some(({ session: split }) => split >= volumeWindowStart)
					? schedule.map(({ date }) => volumes.get(date) ?? null)
					: [],
				benchmark?.change,
				insightsPriceWindow(chart).previousAdjustedClose
			)
		});
	}

	if (![...listings.values()].some(({ close }) => close !== null))
		reject('No traded prices for the target session');

	const snapshot = {
		market: 'US' as const,
		scope,
		session,
		timeZone: 'America/New_York' as const,
		cutoff,
		fx: fxFor(archive.fx, cutoff, session),
		benchmark: benchmark ?? { name: 'S&P 500', change: null },
		companies: Array.from(listings.values()).sort((a, b) => a.id.localeCompare(b.id, 'en'))
	};
	const digest = await sha256(new TextEncoder().encode(JSON.stringify(snapshot)));
	return { ...snapshot, id: `us-${session}-${digest}` };
}
