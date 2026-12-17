export interface AuthBindings {
	AUTH_ORIGIN?: string;
	AUTH_SETUP_KEY?: string;
	ANALYSIS_WORKER_KEY?: string;
	MARKET_DATA_VAULT_KEY?: string;
}

const secretKeyPattern = /^[a-zA-Z0-9_-]{32,128}$/;
const privateAnalysisWorkerRoute =
	/^\/api\/v1\/private-analysis\/worker\/[0-9a-f]{64}\/(claim|input|heartbeat|part|finish|fail)$/;
const privateAnalysisClaimNextRoute = '/api/v1/private-analysis/worker/claim-next';
const privateAnalysisOwnerRoute =
	/^\/api\/v1\/private-analysis\/(?:runs(?:\/[0-9a-f]{64})?|watchlist\/rankings|historical-input\/[0-9a-f]{64})$/;
const privateAnalysisPageRoute = /^\/market-data\/([^/]+)\/analysis$/;
const privateAnalysisPageInstrument = /^(?:jquants|eodhd):[a-zA-Z0-9.:_-]{1,70}$/;
const privateWatchlistAlertsPage = '/market-data/watchlist/analysis/alerts';
const privateWatchlistRunsPage = '/market-data/watchlist/analysis/runs';
const privateWatchlistCohortsPage = '/market-data/watchlist/analysis/cohorts';
const privateWatchlistUniversePage = '/market-data/watchlist/analysis/universe';
const privateWatchlistHistoricalInputPage = '/market-data/watchlist/analysis/historical-input';
const csvDetailPage = /^\/market-data\/csv\/([^/]+)$/;
const csvInstrumentId = /^csv:[0-9a-f]{64}:[A-Z0-9][A-Z0-9._-]{0,23}$/;
const passkeyEntryPosts = new Set([
	'/api/v1/auth/setup-options',
	'/api/v1/auth/setup-verify',
	'/api/v1/auth/login-options',
	'/api/v1/auth/login-verify'
]);

export function configuredAuthOrigin(value: string): URL | null {
	try {
		const url = new URL(value);
		if (url.origin !== value) return null;
		if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))
			return url;
	} catch {
		return null;
	}
	return null;
}

export function isPublicAuthRequest(method: string, pathname: string) {
	return (
		isPasskeyEntryRequest(method, pathname) || (method === 'POST' && pathname === '/preferences')
	);
}

export function isPasskeyEntryRequest(method: string, pathname: string) {
	return (
		((method === 'GET' || method === 'HEAD') && pathname === '/login') ||
		(method === 'POST' && passkeyEntryPosts.has(pathname))
	);
}

export function isPrivateAnalysisOwnerPath(pathname: string) {
	return privateAnalysisOwnerRoute.test(pathname) || isPrivateAnalysisPagePath(pathname);
}

function isPrivateAnalysisPagePath(pathname: string) {
	if (
		pathname === '/market-data/watchlist/analysis' ||
		pathname === privateWatchlistAlertsPage ||
		pathname === privateWatchlistRunsPage ||
		pathname === privateWatchlistCohortsPage ||
		pathname === privateWatchlistUniversePage ||
		pathname === privateWatchlistHistoricalInputPage
	)
		return true;
	const match = privateAnalysisPageRoute.exec(pathname);
	if (!match) return false;
	try {
		return privateAnalysisPageInstrument.test(decodeURIComponent(match[1]));
	} catch {
		return false;
	}
}

type PrivateAnalysisPageTarget =
	| `/market-data/${string}/analysis${'' | `?${string}`}`
	| `${typeof privateWatchlistAlertsPage | typeof privateWatchlistRunsPage | typeof privateWatchlistCohortsPage | typeof privateWatchlistUniversePage | typeof privateWatchlistHistoricalInputPage}${'' | `?${string}`}`;

export function privateAnalysisPageTarget(value: string | null): PrivateAnalysisPageTarget | null {
	if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
	const base = 'https://trendivis.invalid';
	try {
		const target = new URL(value, base);
		if (target.origin === base && isPrivateAnalysisPagePath(target.pathname)) {
			return `${target.pathname}${target.search}` as PrivateAnalysisPageTarget;
		}
	} catch {
		return null;
	}
	return null;
}

function isPrivateCsvPage(url: URL) {
	if (url.pathname === '/market-data/csv') return true;
	if (url.pathname === '/market-data') return url.searchParams.get('source') === 'csv';
	const match = csvDetailPage.exec(url.pathname);
	if (!match) return false;
	try {
		return csvInstrumentId.test(decodeURIComponent(match[1]));
	} catch {
		return false;
	}
}

export function isPrivateCsvOwnerPath(method: string, url: URL) {
	if (method === 'GET' || method === 'HEAD') return isPrivateCsvPage(url);
	return (
		method === 'POST' &&
		(url.pathname === '/api/v1/market-csv/preview' || url.pathname === '/api/v1/market-csv/commit')
	);
}

type PrivateCsvPageTarget =
	`${'/market-data' | '/market-data/csv' | `/market-data/csv/${string}`}${'' | `?${string}`}`;

export function privateCsvPageTarget(value: string | null): PrivateCsvPageTarget | null {
	if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
	const base = 'https://trendivis.invalid';
	try {
		const target = new URL(value, base);
		if (target.origin === base && isPrivateCsvPage(target)) {
			return `${target.pathname}${target.search}` as PrivateCsvPageTarget;
		}
	} catch {
		return null;
	}
	return null;
}

const marketOperationsOwnerPages = [
	'/connections',
	'/market-data/budget',
	'/market-data/backfill',
	'/market-data/topix',
	'/market-data/indices',
	'/market-data/recovery',
	'/market-data/news'
] as const;
type MarketOperationsOwnerPage =
	| (typeof marketOperationsOwnerPages)[number]
	| '/market-data'
	| '/market-data/eodhd:INDX:SOX'
	| `/market-data/indices/${'eodhd' | 'jquants'}/${string}`;
const marketIndexChartPath = /^\/market-data\/indices\/(eodhd|jquants)\/[A-Z0-9][A-Z0-9._-]{0,31}$/;
const nativeSoxChartPath = /^\/market-data\/eodhd(?::|%3[aA])INDX(?::|%3[aA])SOX$/;

function isMarketOperationsPage(pathname: string, renewal: boolean) {
	return (
		(renewal && pathname === '/market-data') ||
		nativeSoxChartPath.test(pathname) ||
		marketIndexChartPath.test(pathname) ||
		marketOperationsOwnerPages.some((path) => path === pathname)
	);
}

export function isPrivateMarketOperationsOwnerPath(method: string, url: URL, renewal = false) {
	return (
		(isMarketOperationsPage(url.pathname, renewal) && ['GET', 'HEAD', 'POST'].includes(method)) ||
		(['GET', 'HEAD'].includes(method) &&
			url.pathname.endsWith('/history') &&
			marketIndexChartPath.test(url.pathname.slice(0, -'/history'.length))) ||
		((url.pathname === '/api/v1/logo-dev-connection' ||
			url.pathname === '/api/v1/market-connection') &&
			method === 'POST')
	);
}

function privateMarketOperationsPageTarget(
	value: string | null,
	renewal: boolean
): `${MarketOperationsOwnerPage}${'' | `?${string}`}` | null {
	if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
	const base = 'https://trendivis.invalid';
	try {
		const target = new URL(value, base);
		if (target.origin === base && isMarketOperationsPage(target.pathname, renewal)) {
			return `${target.pathname}${target.search}` as `${MarketOperationsOwnerPage}${'' | `?${string}`}`;
		}
	} catch {
		return null;
	}
	return null;
}

export function privateOwnerPageTarget(value: string | null, renewal = false) {
	return (
		privateAnalysisPageTarget(value) ??
		privateCsvPageTarget(value) ??
		privateMarketOperationsPageTarget(value, renewal) ??
		insightsPageTarget(value)
	);
}

type InsightsPage =
	| '/today'
	| '/discover'
	| '/saved'
	| '/review'
	| `/review/${string}`
	| '/markets'
	| '/compare'
	| '/learn'
	| '/analyses'
	| `/analyses/${string}`
	| '/ai-settings'
	| '/ai-costs'
	| `/companies/${string}`;
const insightsPagePath =
	/^\/(?:today|discover|saved|review(?:\/[^/]+)?|markets|compare|learn|analyses(?:\/[^/]+)?|ai-settings|ai-costs|companies\/[^/]+(?:\/price-analysis)?)$/;

export function isInsightsPath(pathname: string) {
	return (
		insightsPagePath.test(pathname.replace(/\/$/, '')) ||
		pathname === '/api/v1/insights' ||
		pathname.startsWith('/api/v1/insights/')
	);
}

function insightsPageTarget(value: string | null): `${InsightsPage}${'' | `?${string}`}` | null {
	if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
	try {
		const base = 'https://trendivis.invalid';
		const target = new URL(value, base);
		const path = target.pathname.replace(/\/$/, '');
		if (target.origin === base && insightsPagePath.test(path))
			return `${path as InsightsPage}${target.search as '' | `?${string}`}`;
	} catch {
		return null;
	}
	return null;
}

export function isPrivateAnalysisWorkerPath(pathname: string) {
	return pathname.startsWith('/api/v1/private-analysis/worker/');
}

export function isPrivateAnalysisWorkerRequest(method: string, pathname: string) {
	return (
		method === 'POST' &&
		(pathname === privateAnalysisClaimNextRoute || privateAnalysisWorkerRoute.test(pathname))
	);
}

export function authCookies(origin: URL) {
	const secure = origin.protocol === 'https:';
	return {
		session: secure ? '__Host-trendivis-session' : 'trendivis-local-session',
		flow: secure ? '__Host-trendivis-webauthn' : 'trendivis-local-webauthn',
		options: { path: '/', httpOnly: true, sameSite: 'strict' as const, secure }
	};
}

function isSecretKey(value: unknown): value is string {
	return typeof value === 'string' && secretKeyPattern.test(value);
}

async function matchesSecretKey(configuredKey: unknown, suppliedKey: unknown) {
	if (!isSecretKey(configuredKey) || !isSecretKey(suppliedKey)) return false;
	const encoder = new TextEncoder();
	const [configured, supplied] = await Promise.all(
		[configuredKey, suppliedKey].map(
			async (key) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key)))
		)
	);
	let difference = 0;
	for (let index = 0; index < configured.length; index++) {
		difference |= configured[index] ^ supplied[index];
	}
	return difference === 0;
}

export const hasSetupKey = isSecretKey;
export const matchesSetupKey = matchesSecretKey;

export function matchesAnalysisWorkerKey(configuredKey: unknown, authorization: string | null) {
	const suppliedKey = /^Bearer ([a-zA-Z0-9_-]{32,128})$/i.exec(authorization ?? '')?.[1];
	return matchesSecretKey(configuredKey, suppliedKey);
}
