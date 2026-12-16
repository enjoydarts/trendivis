import type { Workbench } from './lib/server/workbench.ts';
import type { D1EmailBindings } from './lib/server/d1-email.ts';
import type { Locale, Theme } from './lib/server/preferences.ts';
import type { AuthBindings } from './lib/server/auth.ts';
import type { MarketBudgetConfig } from './lib/server/market-budget.ts';
import type { PasskeySession } from './lib/server/passkeys.ts';

declare global {
	namespace App {
		interface Locals {
			workbench: Workbench;
			locale: Locale;
			theme: Theme;
			authOrigin: URL | null;
			passkeySession: PasskeySession | null;
			privateAnalysisWorker: boolean;
		}

		interface PageData {
			locale: Locale;
			theme: Theme;
			logoDevPublishableKey?: string;
		}

		interface Platform {
			ctx?: ExecutionContext;
			env: Cloudflare.Env &
				D1EmailBindings &
				AuthBindings &
				MarketBudgetConfig & {
					D1_USAGE?: AnalyticsEngineDataset;
					INSIGHTS_MODE?: string;
					RENEWAL_HOME?: string;
					RENEWAL_JOBS?: string;
					RENEWAL_NEWS?: string;
					INSIGHTS_EODHD_MODE?: string;
					INSIGHTS_US_LIVE_MODE?: string;
					LOGO_DEV_PUBLISHABLE_KEY?: string;
					US_INSIGHTS?: Queue<{ session: string }>;
					TRENDIVIS_OPENAI_KEY?: string;
					TRENDIVIS_ANTHROPIC_KEY?: string;
					TRENDIVIS_OPENROUTER_KEY?: string;
				};
		}
	}
}

export {};
