import {
	insightsGoals,
	insightsSorts,
	type InsightsCompany,
	type InsightsFilters,
	type InsightsGoal,
	type InsightsMarket,
	type InsightsSnapshot
} from '@trendivis/contracts';
import { evaluateInsights, insightsSectorName, summarizeInsights } from '@trendivis/core';
import type { ExchangeCalendarYears } from '@trendivis/providers';
import type { InsightCompanyResult, InsightSnapshot } from '../../insights/types.ts';
import { demoMarkets } from './demo.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';
import { findLatestSnapshotForSecurity } from './snapshot-security-catalog.ts';
import { insightsMarketStatus } from './market-status.ts';

export class InsightsError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'InsightsError';
		this.status = status;
		this.code = code;
	}
}

type InsightsContext = {
	db: D1Database;
	mode: 'demo' | 'private';
	owner: string;
	store: InsightsSnapshotStore | null;
	snapshots: Map<string, Promise<InsightsSnapshot | null>>;
};

type SavedRow = {
	owner_key: string;
	mode: InsightsContext['mode'];
	market: InsightsMarket;
	instrument_id: string;
	snapshot_id: string;
	goals_json: string;
	budget_yen: string | null;
	budget_usd: string | null;
	baseline_json: string;
	memo: string;
	version: number;
	seen_snapshot_id: string | null;
	created_at: number;
	updated_at: number;
};

const validMarkets = new Set<InsightsMarket>(['JP', 'US']);

export function insightsContext(input: {
	db?: D1Database;
	history?: R2Bucket;
	insightsMode?: string;
	authOrigin: URL | null;
	passkeySession: unknown;
}): InsightsContext {
	const mode = input.insightsMode;
	if (mode !== 'demo' && mode !== 'private') {
		throw new InsightsError(404, 'insights_unavailable', 'Insights are unavailable');
	}
	if (!input.db) {
		throw new InsightsError(503, 'insights_storage_unavailable', 'Insights storage is unavailable');
	}
	if ((input.authOrigin || mode === 'private') && !input.passkeySession) {
		throw new InsightsError(401, 'authentication_required', 'Sign in to continue');
	}
	if (mode === 'private' && (!input.authOrigin || !input.history)) {
		throw new InsightsError(503, 'insights_storage_unavailable', 'Private storage is unavailable');
	}
	return {
		db: input.db,
		mode,
		owner: input.authOrigin ? 'owner:1' : 'fixture:local',
		store:
			mode === 'private' && input.history
				? new InsightsSnapshotStore(input.db, input.history)
				: null,
		snapshots: new Map()
	};
}

export function parseFilters(params: URLSearchParams): InsightsFilters {
	const market = params.get('market');
	if (!market || !validMarkets.has(market as InsightsMarket)) {
		throw new InsightsError(400, 'invalid_market', 'Select JP or US');
	}
	const budgetYenValue = params.get('budgetYen')?.trim() ?? '';
	const budgetUsdValue = params.get('budgetUsd')?.trim() ?? '';
	const hasYenBudget = budgetYenValue.length > 0;
	const hasUsdBudget = budgetUsdValue.length > 0;
	if (hasYenBudget && hasUsdBudget) {
		throw new InsightsError(400, 'invalid_budget', 'Choose one budget currency');
	}
	if (market === 'JP' && hasUsdBudget) {
		throw new InsightsError(400, 'invalid_budget', 'USD budgets are only available for US');
	}
	const goals = params.getAll('goals').flatMap((value) => value.split(','));
	const normalizedGoals = [
		...new Set(
			goals.filter((goal): goal is InsightsGoal =>
				(insightsGoals as readonly string[]).includes(goal)
			)
		)
	];
	if (goals.length !== normalizedGoals.length) {
		throw new InsightsError(400, 'invalid_goal', 'Choose a supported search goal');
	}
	const sortValue = params.get('sort') ?? 'code_asc';
	if (!(insightsSorts as readonly string[]).includes(sortValue)) {
		throw new InsightsError(400, 'invalid_sort', 'Choose a supported sort order');
	}
	const budgetYen = integerBudget(budgetYenValue, 'budgetYen');
	const budgetUsd = decimalBudget(budgetUsdValue, 'budgetUsd');
	const q = params.get('q')?.trim() || undefined;
	if (q && q.length > 200)
		throw new InsightsError(400, 'query_too_long', 'Search text is too long');
	return {
		q,
		goals: normalizedGoals,
		budgetYen,
		budgetUsd,
		venue: params.get('venue') || undefined,
		sector: params.get('sector') || undefined,
		sort: sortValue as InsightsFilters['sort']
	};
}

function integerBudget(value: string | null, name: string) {
	if (value === null || value === '') return undefined;
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
		throw new InsightsError(400, 'invalid_budget', `${name} must be a positive integer`);
	}
	return Number(value);
}

function decimalBudget(value: string | null, name: string) {
	if (value === null || value === '') return undefined;
	if (!/^\d+(\.\d{1,2})?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0) {
		throw new InsightsError(400, 'invalid_budget', `${name} must be a positive amount`);
	}
	return Number(value);
}

function nameCompanySector(market: InsightsMarket, company: InsightsCompany): InsightsCompany {
	const sectorName = insightsSectorName(market, company.sector, company.sectorName);
	return sectorName === company.sectorName ? company : { ...company, sectorName };
}

export async function snapshotFor(context: InsightsContext, market: InsightsMarket, id?: string) {
	if (!context.store) {
		const snapshot = demoMarkets[market];
		return id === undefined || id === snapshot.id ? snapshot : null;
	}
	const key = JSON.stringify([market, id]);
	const cached = context.snapshots.get(key);
	if (cached) return cached;
	const snapshot = (
		id === undefined ? context.store.getLatestCatalog(market) : context.store.getCatalog(market, id)
	).then(
		(catalog) =>
			catalog && {
				...catalog,
				companies: catalog.companies.map((company) => nameCompanySector(market, company))
			}
	);
	context.snapshots.set(key, snapshot);
	return snapshot;
}

export async function loadCompanySnapshot(
	context: InsightsContext,
	snapshot: InsightsSnapshot,
	instrumentId: string
): Promise<InsightsSnapshot> {
	if (!context.store) return snapshot;
	const position = snapshot.companies.findIndex(({ id }) => id === instrumentId);
	if (position < 0) throw new InsightsError(404, 'company_not_found', 'Company not found');
	const company = await context.store.getCompany(
		snapshot.market,
		snapshot.id,
		position,
		instrumentId
	);
	if (!company) throw new InsightsError(404, 'company_not_found', 'Company not found');
	return { ...snapshot, companies: [nameCompanySector(snapshot.market, company)] };
}

export async function companyCatalogFor(
	context: InsightsContext,
	market: InsightsMarket,
	instrumentId: string,
	requestedId?: string
) {
	if (requestedId !== undefined) {
		const catalog = await requireSnapshot(context, market, requestedId);
		const latest = context.store
			? await context.store.getLatestSummary(market)
			: await snapshotFor(context, market);
		const latestId = latest && 'snapshotId' in latest ? latest.snapshotId : latest?.id;
		return { catalog, archivedProfile: latestId !== catalog.id };
	}
	const latest = await snapshotFor(context, market);
	if (latest?.companies.some(({ id }) => id === instrumentId))
		return { catalog: latest, archivedProfile: false };
	const historical = await archivedCompanyCatalog(context, market, instrumentId);
	if (historical) return { catalog: historical, archivedProfile: true };
	return { catalog: latest ?? (await requireSnapshot(context, market)), archivedProfile: false };
}

async function archivedCompanyCatalog(
	context: InsightsContext,
	market: InsightsMarket,
	instrumentId: string
) {
	if (!context.store) return null;
	const id = await findLatestSnapshotForSecurity(context.db, market, instrumentId);
	return id ? snapshotFor(context, market, id) : null;
}

export async function requireSnapshot(
	context: InsightsContext,
	market: InsightsMarket,
	id?: string
) {
	const snapshot = await snapshotFor(context, market, id);
	if (snapshot) return snapshot;
	if (id !== undefined && (await snapshotFor(context, market)))
		throw new InsightsError(
			409,
			'snapshot_changed',
			'集計版が見つかりません。最新の版を開いてください。'
		);
	throw new InsightsError(409, 'market_preparing', '市場データを準備しています。');
}

export function pageSnapshot(snapshot: InsightsSnapshot): InsightSnapshot {
	return {
		market: snapshot.market,
		scope: snapshot.scope,
		id: snapshot.id,
		session: snapshot.session,
		timeZone: snapshot.timeZone,
		cutoff: snapshot.cutoff,
		fx: snapshot.fx,
		benchmark: snapshot.benchmark,
		companies: []
	};
}

export async function marketSummary(
	context: InsightsContext,
	market: InsightsMarket,
	calendarYears?: ExchangeCalendarYears
) {
	if (context.store) {
		const summary = await context.store.getLatestSummary(market);
		if (summary) {
			const namedSectors = (sectors: typeof summary.top) =>
				sectors.flatMap((sector) => {
					const name = insightsSectorName(market, sector.code, sector.name);
					return name ? [{ ...sector, name }] : [];
				});
			return {
				...summary,
				top: namedSectors(summary.top),
				bottom: namedSectors(summary.bottom),
				id: summary.snapshotId,
				...insightsMarketStatus(market, summary.session, Date.now(), calendarYears)
			};
		}
	} else {
		const snapshot = demoMarkets[market];
		return {
			...summarizeInsights(snapshot),
			id: snapshot.id,
			fx: snapshot.fx,
			sessionState: undefined,
			expectedSession: null
		};
	}
	return {
		market,
		status: 'preparing' as const,
		id: null,
		snapshotId: null,
		session: null,
		cutoff: null,
		timeZone: market === 'JP' ? 'Asia/Tokyo' : 'America/New_York',
		benchmark: null,
		scope: undefined,
		...insightsMarketStatus(market, null, Date.now(), calendarYears),
		fx: null,
		coverage: {
			target: 0,
			comparable: 0,
			rising: 0,
			falling: 0,
			flat: 0,
			unknown: 0,
			unclassified: 0
		},
		risingRatio: null,
		breadth: 'insufficient' as const,
		top: [],
		bottom: []
	};
}

export function toPageResult(
	market: InsightsMarket,
	snapshot: Pick<InsightsSnapshot, 'id'>,
	result: ReturnType<typeof evaluateInsights>,
	includeChart = false
): InsightCompanyResult {
	return {
		...result,
		company: {
			...result.company,
			peerEquity: result.company.peerEquity?.median ?? null,
			peerPer: result.company.peerPer?.median ?? null,
			chart: includeChart
				? result.company.chart.map(({ date, close }) => ({ session: date, close }))
				: []
		},
		checks: result.checks,
		nativeCost: result.nativeCost,
		costYen: result.costYen,
		trailingYield: result.trailingYield,
		change: result.change,
		market,
		snapshotId: snapshot.id
	};
}

function ownerRows(context: InsightsContext) {
	return context.db
		.prepare(
			`SELECT owner_key, mode, market, instrument_id, snapshot_id, goals_json,
			 budget_yen, budget_usd, baseline_json, memo, version, seen_snapshot_id,
			 created_at, updated_at
			 FROM insights_saved_company WHERE owner_key = ? AND mode = ?`
		)
		.bind(context.owner, context.mode);
}

export async function listSavedCompanyIds(context: InsightsContext): Promise<string[]> {
	const { results } = await context.db
		.prepare(
			`SELECT market, instrument_id FROM insights_saved_company
		WHERE owner_key = ? AND mode = ?`
		)
		.bind(context.owner, context.mode)
		.all<Pick<SavedRow, 'market' | 'instrument_id'>>();
	return results.map(({ market, instrument_id }) => `${market}:${instrument_id}`);
}

function parseSavedGoals(value: string): InsightsGoal[] {
	try {
		const decoded: unknown = JSON.parse(value);
		return Array.isArray(decoded)
			? decoded.filter((goal): goal is InsightsGoal =>
					(insightsGoals as readonly unknown[]).includes(goal)
				)
			: [];
	} catch {
		return [];
	}
}

function baselineState(value: string) {
	try {
		const parsed = JSON.parse(value) as {
			states?: Record<string, string>;
			values?: Record<string, number | null>;
		};
		return { states: parsed.states ?? {}, values: parsed.values ?? {} };
	} catch {
		return { states: {}, values: {} };
	}
}

async function savedItem(context: InsightsContext, row: SavedRow) {
	const latest = await snapshotFor(context, row.market);
	const current = latest?.companies.find(({ id }) => id === row.instrument_id);
	const snapshot = current
		? latest
		: ((await archivedCompanyCatalog(context, row.market, row.instrument_id)) ??
			(await snapshotFor(context, row.market, row.snapshot_id)));
	if (!snapshot) return null;
	const company = current ?? snapshot.companies.find(({ id }) => id === row.instrument_id);
	if (!company) return null;
	const goals = parseSavedGoals(row.goals_json);
	const filters: InsightsFilters = {
		goals,
		budgetYen: row.budget_yen ? Number(row.budget_yen) : undefined,
		budgetUsd: row.budget_usd ? Number(row.budget_usd) : undefined
	};
	const result = evaluateInsights(snapshot, company, filters);
	const baseline = baselineState(row.baseline_json);
	const oldState = baseline.states;
	const oldValues = baseline.values;
	const conditionCrossed = result.checks.some((check) => {
		const previous = oldState[check.goal];
		return (
			(previous === 'match' && check.state === 'excluded') ||
			(previous === 'excluded' && check.state === 'match')
		);
	});
	const change = snapshot.id !== row.snapshot_id && conditionCrossed ? 'changed' : 'unchanged';
	return {
		...result,
		market: row.market,
		snapshotId: snapshot.id,
		snapshotSession: snapshot.session,
		snapshotScope: snapshot.scope,
		goals,
		budgetYen: filters.budgetYen,
		budgetUsd: filters.budgetUsd,
		memo: row.memo,
		version: row.version,
		savedAt: row.created_at,
		updatedAt: row.updated_at,
		seenSnapshotId: row.seen_snapshot_id,
		changeState: change,
		baselineSnapshotId: row.snapshot_id,
		previousValues: oldValues
	};
}

async function readSaved(context: InsightsContext) {
	const result = await ownerRows(context).all<SavedRow>();
	const items = await Promise.all((result.results ?? []).map((row) => savedItem(context, row)));
	return items.filter((item) => item !== null);
}

export async function listSaved(context: InsightsContext) {
	const items = await readSaved(context);
	items.sort((a, b) => {
		const aChanged = a.changeState !== 'unchanged' && a.seenSnapshotId !== a.snapshotId;
		const bChanged = b.changeState !== 'unchanged' && b.seenSnapshotId !== b.snapshotId;
		return (
			Number(bChanged) - Number(aChanged) ||
			b.savedAt - a.savedAt ||
			a.company.id.localeCompare(b.company.id, 'en')
		);
	});
	return items;
}

export async function insightsToday(
	context: InsightsContext,
	calendarYears?: ExchangeCalendarYears
) {
	const [snapshots, saved] = await Promise.all([
		Promise.all(
			(['JP', 'US'] as const).map((market) => marketSummary(context, market, calendarYears))
		),
		listSaved(context)
	]);
	return { snapshots, focus: saved };
}

export async function saveCompany(
	context: InsightsContext,
	input: {
		market: string;
		instrumentId: string;
		snapshotId: string;
		goals: string[];
		budgetYen?: string | null;
		budgetUsd?: string | null;
		expectedVersion?: number;
		memo?: string;
	}
) {
	if (!validMarkets.has(input.market as InsightsMarket))
		throw new InsightsError(400, 'invalid_market', 'Select JP or US');
	const memo = input.memo?.trim();
	if (memo && memo.length > 500)
		throw new InsightsError(400, 'memo_too_long', 'Memo must be 500 characters or fewer');
	const market = input.market as InsightsMarket;
	const snapshot = await requireSnapshot(context, market, input.snapshotId);
	const company = snapshot.companies.find(({ id }) => id === input.instrumentId);
	if (!company) throw new InsightsError(404, 'company_not_found', 'Company not found');
	const filters = parseFilters(
		new URLSearchParams({
			market,
			...(input.goals.length ? { goals: input.goals.join(',') } : {}),
			...(input.budgetYen ? { budgetYen: input.budgetYen } : {}),
			...(input.budgetUsd ? { budgetUsd: input.budgetUsd } : {})
		})
	);
	const result = evaluateInsights(snapshot, company, filters);
	const baseline = JSON.stringify({
		states: Object.fromEntries(result.checks.map(({ goal, state }) => [goal, state])),
		values: Object.fromEntries(result.checks.map(({ goal, value }) => [goal, value]))
	});
	const now = Date.now();
	const existing = await context.db
		.prepare(
			`SELECT owner_key, mode, market, instrument_id, snapshot_id, goals_json, budget_yen, budget_usd,
		 baseline_json, memo, version, seen_snapshot_id, created_at, updated_at
		 FROM insights_saved_company WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ?`
		)
		.bind(context.owner, context.mode, market, company.id)
		.first<SavedRow>();
	if (existing) {
		if (input.expectedVersion === undefined) {
			const sameConditions =
				existing.snapshot_id === snapshot.id &&
				JSON.stringify(parseSavedGoals(existing.goals_json)) === JSON.stringify(filters.goals) &&
				existing.budget_yen === (filters.budgetYen?.toString() ?? null) &&
				existing.budget_usd === (filters.budgetUsd?.toString() ?? null) &&
				(memo === undefined || existing.memo === memo);
			if (sameConditions)
				return { saved: true, market, instrumentId: company.id, version: existing.version };
			throw new InsightsError(
				409,
				'saved_conflict',
				'Saved company already exists. Reload it before updating'
			);
		}
		assertVersion(existing, input.expectedVersion);
		const result = await context.db
			.prepare(
				`UPDATE insights_saved_company SET snapshot_id = ?, goals_json = ?, budget_yen = ?, budget_usd = ?,
			 baseline_json = ?, memo = ?, seen_snapshot_id = NULL, version = version + 1, updated_at = ?
			 WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ? AND version = ?`
			)
			.bind(
				snapshot.id,
				JSON.stringify(filters.goals),
				filters.budgetYen?.toString() ?? null,
				filters.budgetUsd?.toString() ?? null,
				baseline,
				memo ?? existing.memo,
				now,
				context.owner,
				context.mode,
				market,
				company.id,
				existing.version
			)
			.run();
		if (!result.success || result.meta.changes !== 1)
			throw new InsightsError(409, 'saved_conflict', 'Saved company changed. Reload and try again');
	} else {
		if (input.expectedVersion !== undefined)
			throw new InsightsError(409, 'saved_conflict', 'Saved company no longer exists');
		const inserted = await context.db
			.prepare(
				`INSERT INTO insights_saved_company
			 (owner_key, mode, market, instrument_id, snapshot_id, goals_json, budget_yen, budget_usd, baseline_json, memo, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(owner_key, mode, market, instrument_id) DO NOTHING`
			)
			.bind(
				context.owner,
				context.mode,
				market,
				company.id,
				snapshot.id,
				JSON.stringify(filters.goals),
				filters.budgetYen?.toString() ?? null,
				filters.budgetUsd?.toString() ?? null,
				baseline,
				memo ?? '',
				now,
				now
			)
			.run();
		if (!inserted.success || inserted.meta.changes !== 1)
			throw new InsightsError(
				409,
				'saved_conflict',
				'Company was saved in another request. Reload before continuing'
			);
	}
	return { saved: true, market, instrumentId: company.id };
}

export async function updateSavedMemo(
	context: InsightsContext,
	input: {
		market: string;
		instrumentId: string;
		version: number;
		memo: string;
	}
) {
	const memo = input.memo.trim();
	if (memo.length > 500)
		throw new InsightsError(400, 'memo_too_long', 'Memo must be 500 characters or fewer');
	const row = await findSavedRow(context, input.market, input.instrumentId);
	assertVersion(row, input.version);
	const result = await context.db
		.prepare(
			`UPDATE insights_saved_company SET memo = ?, version = version + 1, updated_at = ?
		 WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ? AND version = ?`
		)
		.bind(
			memo,
			Date.now(),
			context.owner,
			context.mode,
			row.market,
			row.instrument_id,
			input.version
		)
		.run();
	if (!result.success || result.meta.changes !== 1)
		throw new InsightsError(409, 'saved_conflict', 'Saved company changed. Reload and try again');
	return { saved: true, version: input.version + 1 };
}

export async function removeSaved(
	context: InsightsContext,
	input: {
		market: string;
		instrumentId: string;
		version?: number;
		confirmMemo: boolean;
	}
) {
	let row: SavedRow;
	try {
		row = await findSavedRow(context, input.market, input.instrumentId);
	} catch (error) {
		if (error instanceof InsightsError && error.status === 404) return { removed: true };
		throw error;
	}
	if (input.version === undefined)
		throw new InsightsError(400, 'invalid_version', 'A saved version is required');
	assertVersion(row, input.version);
	if (row.memo && !input.confirmMemo)
		throw new InsightsError(409, 'memo_confirmation_required', 'Confirm removal of the saved memo');
	const result = await context.db
		.prepare(
			`DELETE FROM insights_saved_company WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ? AND version = ?`
		)
		.bind(context.owner, context.mode, row.market, row.instrument_id, input.version)
		.run();
	if (!result.success || result.meta.changes !== 1)
		throw new InsightsError(409, 'saved_conflict', 'Saved company changed. Reload and try again');
	return { removed: true };
}

export async function markSavedSeen(
	context: InsightsContext,
	input: {
		market: string;
		instrumentId: string;
		snapshotId: string;
	}
) {
	const row = await findSavedRow(context, input.market, input.instrumentId);
	const snapshot = await requireSnapshot(context, row.market, input.snapshotId);
	if (!snapshot.companies.some((company) => company.id === row.instrument_id))
		throw new InsightsError(404, 'company_not_found', 'Company not found');
	const latestSnapshotId = context.store
		? (await context.store.getLatestSummary(row.market))?.snapshotId
		: snapshot.id;
	if (snapshot.id !== latestSnapshotId) return { seen: false, snapshotId: snapshot.id };
	await context.db
		.prepare(
			`UPDATE insights_saved_company SET seen_snapshot_id = ?
		 WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ?`
		)
		.bind(snapshot.id, context.owner, context.mode, row.market, row.instrument_id)
		.run();
	return { seen: true, snapshotId: snapshot.id };
}

async function findSavedRow(context: InsightsContext, market: string, instrumentId: string) {
	if (!validMarkets.has(market as InsightsMarket))
		throw new InsightsError(400, 'invalid_market', 'Select JP or US');
	const row = await context.db
		.prepare(
			`SELECT owner_key, mode, market, instrument_id, snapshot_id, goals_json, budget_yen, budget_usd,
		 baseline_json, memo, version, seen_snapshot_id, created_at, updated_at
		 FROM insights_saved_company WHERE owner_key = ? AND mode = ? AND market = ? AND instrument_id = ?`
		)
		.bind(context.owner, context.mode, market, instrumentId)
		.first<SavedRow>();
	if (!row) throw new InsightsError(404, 'saved_company_not_found', 'Saved company not found');
	return row;
}

function assertVersion(row: SavedRow, version: number) {
	if (!Number.isSafeInteger(version) || version < 1)
		throw new InsightsError(400, 'invalid_version', 'A saved version is required');
	if (row.version !== version)
		throw new InsightsError(409, 'saved_conflict', 'Saved company changed. Reload and try again');
}

export function searchCompany(snapshot: InsightsSnapshot, id: string, filters: InsightsFilters) {
	const company = snapshot.companies.find((item) => item.id === id);
	if (!company) throw new InsightsError(404, 'company_not_found', 'Company not found');
	return { snapshot, result: evaluateInsights(snapshot, company, filters) };
}

function encodePageCursor(value: string) {
	const bytes = new TextEncoder().encode(value);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodePageCursor(value: string) {
	if (value.length > 2048)
		throw new InsightsError(400, 'invalid_cursor', 'Search cursor is too long');
	try {
		const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
		const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
		const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw new InsightsError(400, 'invalid_cursor', 'Search cursor is invalid');
	}
}

export function pageItems<T>(
	items: T[],
	snapshotId: string,
	filters: InsightsFilters,
	cursor: string | null,
	limit: number
) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
		throw new InsightsError(400, 'invalid_limit', 'Limit must be between 1 and 100');
	const key = JSON.stringify(filters);
	let offset = 0;
	if (cursor) {
		try {
			const data = JSON.parse(decodePageCursor(cursor)) as {
				snapshotId: string;
				key: string;
				offset: number;
			};
			if (
				data.snapshotId !== snapshotId ||
				data.key !== key ||
				!Number.isSafeInteger(data.offset) ||
				data.offset < 0
			)
				throw new Error('cursor mismatch');
			offset = data.offset;
		} catch {
			throw new InsightsError(400, 'invalid_cursor', 'Search cursor is no longer valid');
		}
	}
	const slice = items.slice(offset, offset + limit);
	const nextOffset = offset + slice.length;
	const cursorAt = (position: number) =>
		encodePageCursor(JSON.stringify({ snapshotId, key, offset: position }));
	return {
		items: slice,
		nextCursor: nextOffset < items.length ? cursorAt(nextOffset) : null,
		previousCursor: offset > 0 ? cursorAt(Math.max(0, offset - limit)) : null
	};
}

export function validationFilters(params: URLSearchParams, market: InsightsMarket) {
	const supplied = new URLSearchParams(params);
	supplied.set('market', market);
	return parseFilters(supplied);
}
