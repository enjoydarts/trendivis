import { json } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { apiError } from '../../../../../lib/server/api.ts';
import { readExchangeCalendarYears } from '../../../../../lib/server/market-calendar-years.ts';
import {
	InsightsError,
	companyCatalogFor,
	insightsContext,
	listSaved,
	loadCompanySnapshot,
	markSavedSeen,
	pageItems,
	parseFilters,
	saveCompany,
	searchCompany,
	requireSnapshot,
	marketSummary,
	removeSaved,
	snapshotFor
} from '../../../../../lib/server/insights/service.ts';
import { evaluateInsights, searchInsights } from '@trendivis/core';
import type { InsightsGoal, InsightsMarket } from '@trendivis/contracts';

type InsightsEvent = RequestEvent<{ path: string }>;

function context(event: InsightsEvent) {
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

function errorResponse(error: unknown) {
	if (error instanceof InsightsError) return apiError(error.status, error.code, error.message);
	console.error('Insights API request failed');
	return apiError(503, 'insights_storage_unavailable', 'Insights storage is unavailable');
}

async function bodyObject(request: Request): Promise<Record<string, unknown>> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		throw new InsightsError(400, 'invalid_body', 'Request body must be valid JSON');
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new InsightsError(400, 'invalid_body', 'Request body must be an object');
	}
	return body as Record<string, unknown>;
}

function textValue(value: unknown, field: string) {
	if (typeof value !== 'string' || !value.trim())
		throw new InsightsError(400, 'invalid_body', `${field} is required`);
	return value.trim();
}

function stringList(value: unknown, field: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
		throw new InsightsError(400, 'invalid_body', `${field} must be a list of strings`);
	}
	return value as string[];
}

function budgetString(value: unknown, field: string) {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return String(value);
	throw new InsightsError(400, 'invalid_body', `${field} must be a positive amount`);
}

function numberValue(value: unknown, field: string) {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new InsightsError(400, 'invalid_body', `${field} must be a positive integer`);
	}
	return value;
}

function assertSnapshotId(
	service: ReturnType<typeof insightsContext>,
	market: InsightsMarket,
	value: string | null
) {
	if (!value) throw new InsightsError(400, 'snapshot_required', 'snapshotId is required');
	return requireSnapshot(service, market, value);
}

function marketParam(value: string | null): InsightsMarket {
	if (value !== 'JP' && value !== 'US')
		throw new InsightsError(400, 'invalid_market', 'Select JP or US');
	return value;
}

function pageLimit(value: string | null) {
	if (value === null) return 25;
	if (!/^\d+$/.test(value))
		throw new InsightsError(400, 'invalid_limit', 'Limit must be between 1 and 100');
	const limit = Number(value);
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
		throw new InsightsError(400, 'invalid_limit', 'Limit must be between 1 and 100');
	return limit;
}

function savedIdentifier(path: string) {
	const match = path.match(/^saved\/([^/]+)(?:\/(seen))?$/);
	if (!match) return null;
	return { id: match[1], seen: match[2] === 'seen' };
}

function apiItem(
	market: InsightsMarket,
	snapshotId: string,
	result: ReturnType<typeof evaluateInsights>,
	includeChart = false
) {
	const company = result.company;
	return {
		market,
		snapshotId,
		instrumentId: company.id,
		code: company.code,
		name: company.name,
		venue: company.venue,
		sector: company.sector,
		sectorName: company.sectorName,
		currency: result.currency,
		shares: result.shares,
		nativeCost: result.nativeCost === null ? null : String(result.nativeCost),
		costYen: result.costYen === null ? null : String(result.costYen),
		fx: result.fx
			? {
					pair: 'USDJPY',
					rate: String(result.fx.rate),
					date: result.fx.date,
					revisionId: result.fx.revisionId
				}
			: null,
		dividendBasis: result.dividendBasis,
		trailingYield: result.trailingYield === null ? null : String(result.trailingYield),
		change: result.change === null ? null : String(result.change),
		checks: result.checks,
		cautions: [...new Set(result.checks.flatMap((check) => (check.reason ? [check.reason] : [])))],
		close: company.close,
		previousAdjustedClose: company.previousAdjustedClose,
		revenue: company.revenue,
		previousRevenue: company.previousRevenue,
		operatingProfit: company.operatingProfit,
		previousOperatingProfit: company.previousOperatingProfit,
		equityRatio: company.equityRatio,
		peerEquity: company.peerEquity,
		per: company.per,
		peerPer: company.peerPer,
		average25: company.average25,
		priorAverage25: company.priorAverage25,
		...(includeChart ? { chart: company.chart } : {})
	};
}

function evidenceFormula(
	goal: InsightsGoal,
	market: InsightsMarket,
	filters: ReturnType<typeof parseFilters>
) {
	switch (goal) {
		case 'B':
			return market === 'JP'
				? 'close × 100 ≤ budgetYen'
				: filters.budgetUsd !== undefined
					? 'close × 1 ≤ budgetUsd'
					: 'close × 1 × USDJPY ≤ budgetYen';
		case 'D':
			return 'dividendPerShare ÷ close ≥ 0.03';
		case 'G':
			return 'revenueGrowth ≥ 0.05 and operatingProfitGrowth ≥ 0.05';
		case 'F':
			return 'equityRatio ≥ max(0.40, peerEquityMedian)';
		case 'V':
			return '0 < per ≤ peerPerMedian × 0.8';
		case 'T':
			return 'close > average25 > priorAverage25';
	}
}

function evidencePeriod(goal: InsightsGoal, market: InsightsMarket) {
	if (goal === 'D' && market === 'US') return '12 months through snapshot session, ex-date basis';
	if (goal === 'D') return 'latest fiscal year';
	if (goal === 'G' || goal === 'F') return 'latest and previous fiscal years';
	if (goal === 'T') return 'snapshot session and previous 30 trading sessions';
	return 'snapshot session';
}

async function handleGet(event: InsightsEvent) {
	const service = context(event);
	const { path } = event.params;
	const params = event.url.searchParams;
	if (path === 'market') {
		const market = params.get('market') ?? 'ALL';
		if (market !== 'ALL' && market !== 'JP' && market !== 'US')
			throw new InsightsError(400, 'invalid_market', 'Select JP, US, or ALL');
		const markets = (market === 'ALL' ? ['JP', 'US'] : [market]) as InsightsMarket[];
		const calendarYears =
			service.mode === 'private' ? await readExchangeCalendarYears(service.db) : undefined;
		const summaries = await Promise.all(
			markets.map((key) => marketSummary(service, key, calendarYears))
		);
		return json(
			{ markets: summaries },
			{ status: summaries.every((item) => item.status === 'preparing') ? 202 : 200 }
		);
	}
	if (path === 'companies') {
		const filters = parseFilters(params);
		const market = marketParam(params.get('market'));
		const snapshotId = params.get('snapshotId');
		const limit = pageLimit(params.get('limit'));
		const snapshot = snapshotId
			? await assertSnapshotId(service, market, snapshotId)
			: await snapshotFor(service, market);
		if (!snapshot)
			return json(
				{ market, status: 'preparing', snapshotId: null, items: [], nextCursor: null },
				{ status: 202 }
			);
		const { counts, items, unknownByGoal, relaxations } = searchInsights(snapshot, filters);
		const page = pageItems(items, snapshot.id, filters, params.get('cursor'), limit);
		return json({
			market,
			snapshotId: snapshot.id,
			session: snapshot.session,
			counts,
			unknownByGoal,
			relaxations,
			items: page.items.map((item) => apiItem(market, snapshot.id, item)),
			nextCursor: page.nextCursor
		});
	}
	if (path.startsWith('companies/')) {
		const market = marketParam(params.get('market'));
		const id = path.slice('companies/'.length);
		const { catalog, archivedProfile } = await companyCatalogFor(
			service,
			market,
			id,
			params.get('snapshotId') ?? undefined
		);
		const snapshot = await loadCompanySnapshot(service, catalog, id);
		const filters = parseFilters(params);
		const found = searchCompany(snapshot, id, filters);
		return json({
			...apiItem(market, snapshot.id, found.result, true),
			archivedProfile,
			session: snapshot.session,
			snapshot: {
				id: snapshot.id,
				session: snapshot.session,
				timeZone: snapshot.timeZone,
				cutoff: snapshot.cutoff,
				fx: snapshot.fx,
				benchmark: snapshot.benchmark
			}
		});
	}
	if (path.startsWith('evidence/')) {
		const market = marketParam(params.get('market'));
		const snapshot = await assertSnapshotId(service, market, params.get('snapshotId'));
		const evidenceId = path.slice('evidence/'.length);
		const prefix = `${snapshot.id}:`;
		if (!evidenceId.startsWith(prefix))
			throw new InsightsError(404, 'evidence_not_found', 'Evidence not found');
		const tail = evidenceId.slice(prefix.length);
		const split = tail.lastIndexOf(':');
		const id = tail.slice(0, split);
		const goal = tail.slice(split + 1) as InsightsGoal;
		const company = snapshot.companies.find((item) => item.id === id);
		if (!company || !['B', 'D', 'G', 'F', 'V', 'T'].includes(goal))
			throw new InsightsError(404, 'evidence_not_found', 'Evidence not found');
		const filters = parseFilters(params);
		const result = evaluateInsights(snapshot, company, { ...filters, goals: [goal] });
		const check = result.checks[0];
		return json({
			evidenceId,
			market,
			snapshotId: snapshot.id,
			instrumentId: id,
			goal,
			check,
			formula: evidenceFormula(goal, market, filters),
			period: evidencePeriod(goal, market),
			unit:
				goal === 'B'
					? market === 'JP' || filters.budgetUsd !== undefined
						? market === 'JP'
							? 'JPY'
							: 'USD'
						: 'USD and JPY'
					: goal === 'D'
						? 'ratio'
						: 'market-specific',
			inputs: {
				close: company.close,
				previousAdjustedClose: company.previousAdjustedClose,
				dividendPerShare: company.dividendPerShare,
				revenue: company.revenue,
				previousRevenue: company.previousRevenue,
				operatingProfit: company.operatingProfit,
				previousOperatingProfit: company.previousOperatingProfit,
				equityRatio: company.equityRatio,
				peerEquity: company.peerEquity,
				per: company.per,
				peerPer: company.peerPer,
				average25: company.average25,
				priorAverage25: company.priorAverage25
			},
			source: {
				kind:
					service.mode === 'demo'
						? 'synthetic_demo'
						: market === 'JP'
							? 'jquants_archive'
							: 'owner_import',
				observedAt: snapshot.cutoff
			}
		});
	}
	if (path === 'saved') {
		const items = await listSaved(service);
		const limit = pageLimit(params.get('limit'));
		const cursor = params.get('cursor');
		let offset = 0;
		if (cursor) {
			if (!/^\d+$/.test(cursor))
				throw new InsightsError(400, 'invalid_cursor', 'Saved cursor is invalid');
			offset = Number(cursor);
		}
		const page = items.slice(offset, offset + limit);
		return json({
			items: page.map((item) => ({
				...apiItem(item.market, item.snapshotId, item),
				goals: item.goals,
				budgetYen: item.budgetYen,
				budgetUsd: item.budgetUsd,
				memo: item.memo,
				version: item.version,
				savedAt: item.savedAt,
				updatedAt: item.updatedAt,
				seenSnapshotId: item.seenSnapshotId,
				changeState: item.changeState,
				baselineSnapshotId: item.baselineSnapshotId,
				previousValues: item.previousValues
			})),
			nextCursor: offset + page.length < items.length ? String(offset + page.length) : null
		});
	}
	const identifier = savedIdentifier(path);
	if (identifier && !identifier.seen) {
		const market = marketParam(params.get('market'));
		const items = await listSaved(service);
		const item = items.find(
			(entry) => entry.market === market && entry.company.id === identifier.id
		);
		if (!item) throw new InsightsError(404, 'saved_company_not_found', 'Saved company not found');
		return json({
			item: {
				...apiItem(item.market, item.snapshotId, item),
				goals: item.goals,
				budgetYen: item.budgetYen,
				budgetUsd: item.budgetUsd,
				memo: item.memo,
				version: item.version,
				savedAt: item.savedAt,
				seenSnapshotId: item.seenSnapshotId,
				changeState: item.changeState
			}
		});
	}
	throw new InsightsError(404, 'insights_route_not_found', 'Insights route not found');
}

async function handleWrite(event: InsightsEvent) {
	const service = context(event);
	const { path } = event.params;
	const method = event.request.method;
	const params = event.url.searchParams;
	const identifier = savedIdentifier(path);
	if (path === 'saved' && method === 'PUT') {
		const body = await bodyObject(event.request);
		const market = textValue(body.market, 'market');
		const instrumentId = textValue(body.instrumentId, 'instrumentId');
		const result = await saveCompany(service, {
			market,
			instrumentId,
			snapshotId: textValue(body.snapshotId, 'snapshotId'),
			goals: stringList(body.goals, 'goals'),
			budgetYen: budgetString(body.budgetYen, 'budgetYen'),
			budgetUsd: budgetString(body.budgetUsd, 'budgetUsd'),
			expectedVersion:
				typeof body.version === 'number' ? numberValue(body.version, 'version') : undefined,
			memo: typeof body.memo === 'string' ? body.memo : undefined
		});
		return json(result, { status: 201 });
	}
	if (identifier?.seen && method === 'PUT') {
		const body = await bodyObject(event.request);
		return json(
			await markSavedSeen(service, {
				market: textValue(body.market, 'market'),
				instrumentId: identifier.id,
				snapshotId: textValue(body.snapshotId, 'snapshotId')
			})
		);
	}
	if (identifier && !identifier.seen && method === 'PUT') {
		const body = await bodyObject(event.request);
		const market = textValue(body.market, 'market');
		const version = numberValue(body.version, 'version');
		const goals = stringList(body.goals, 'goals');
		const result = await saveCompany(service, {
			market,
			instrumentId: identifier.id,
			snapshotId: textValue(body.snapshotId, 'snapshotId'),
			goals,
			budgetYen: budgetString(body.budgetYen, 'budgetYen'),
			budgetUsd: budgetString(body.budgetUsd, 'budgetUsd'),
			expectedVersion: version,
			memo: typeof body.memo === 'string' ? body.memo : undefined
		});
		return json(result);
	}
	if (identifier && !identifier.seen && method === 'DELETE') {
		const market = marketParam(params.get('market'));
		const versionValue = params.get('version');
		if (versionValue !== null && !/^\d+$/.test(versionValue))
			throw new InsightsError(400, 'invalid_version', 'A saved version is invalid');
		const confirmMemo = params.get('confirmMemo') === 'true';
		return json(
			await removeSaved(service, {
				market,
				instrumentId: identifier.id,
				version: versionValue === null ? undefined : Number(versionValue),
				confirmMemo
			})
		);
	}
	throw new InsightsError(404, 'insights_route_not_found', 'Insights route not found');
}

export async function GET(event: InsightsEvent) {
	try {
		return await handleGet(event);
	} catch (error) {
		return errorResponse(error);
	}
}

export async function PUT(event: InsightsEvent) {
	try {
		return await handleWrite(event);
	} catch (error) {
		return errorResponse(error);
	}
}

export async function DELETE(event: InsightsEvent) {
	try {
		return await handleWrite(event);
	} catch (error) {
		return errorResponse(error);
	}
}
