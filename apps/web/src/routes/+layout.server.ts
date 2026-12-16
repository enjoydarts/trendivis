import { renewalEnabled } from '$lib/server/insights/renewal-store.ts';
import type { LayoutServerLoad } from './$types';
import { isResearchTool, researchSection } from '$lib/insights/navigation.ts';
import { isTheme, themeCookie } from '$lib/server/preferences.ts';
import { insightsContext, marketSummary } from '$lib/server/insights/service.ts';
import { readUsdJpy } from '$lib/server/insights/usd-jpy.ts';
import { resolveLogoDevPublishableKey } from '$lib/server/logo-dev-settings.ts';

export const prerender = false;

export const load: LayoutServerLoad = async ({ locals, platform, cookies, route, depends }) => {
	const env = platform?.env;
	const mode = env?.INSIGHTS_MODE;
	const researchMode: 'demo' | 'private' | null =
		mode === 'demo' || mode === 'private' ? mode : null;
	const signedIn = locals.passkeySession !== null;
	const insightsEnabled = mode === 'demo' || (mode === 'private' && signedIn);
	const section = researchSection(route.id);
	const preferredTheme = cookies.get(themeCookie);
	const logoDevPublishableKey =
		insightsEnabled && section && !isResearchTool(section) && env?.DB
			? await resolveLogoDevPublishableKey(
					env.DB,
					env.MARKET_DATA_VAULT_KEY,
					env.LOGO_DEV_PUBLISHABLE_KEY
				)
			: undefined;
	const pollsFx = mode === 'private' && signedIn && Boolean(section && env?.DB);
	if (pollsFx) depends('app:usd-jpy');
	const quote = pollsFx && env?.DB ? await readUsdJpy(env.DB).catch(() => null) : null;
	const quoteIsFresh = quote !== null && Date.now() - quote.quoteTimestamp < 15 * 60_000;
	let dailyFx: { rate: number; date: string } | null = null;
	if (insightsEnabled && section && !quoteIsFresh) {
		try {
			const market = await marketSummary(
				insightsContext({
					db: platform?.env.DB,
					history: platform?.env.HISTORY,
					insightsMode: mode,
					authOrigin: locals.authOrigin,
					passkeySession: locals.passkeySession
				}),
				'US'
			);
			if (market.fx && market.session) {
				const age = (Date.parse(market.session) - Date.parse(market.fx.date)) / 86_400_000;
				if (age >= 0 && age <= 3 && market.fx.rate > 0) dailyFx = market.fx;
			}
		} catch {
			// An unavailable quote must not block navigation.
		}
	}
	const researchFx =
		quote && (quoteIsFresh || !dailyFx || quote.quoteTimestamp >= Date.parse(dailyFx.date))
			? { kind: 'quote' as const, ...quote, stale: !quoteIsFresh }
			: dailyFx && { kind: 'daily' as const, ...dailyFx };
	return {
		locale: locals.locale,
		theme: locals.theme,
		passkeyEnabled: locals.authOrigin !== null,
		signedIn,
		insightsEnabled,
		renewalEnabled: renewalEnabled(env),
		workbenchEnabled: locals.authOrigin === null || platform?.env.FIXTURE_MODE === 'enabled',
		researchMode,
		researchTheme: isTheme(preferredTheme) ? preferredTheme : ('light' as const),
		researchFx,
		pollsFx,
		logoDevPublishableKey
	};
};
