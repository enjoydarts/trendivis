import type { Workbench } from './lib/server/workbench.ts';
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
		}

		interface Platform {
			env: Cloudflare.Env & AuthBindings & MarketBudgetConfig;
		}
	}
}

export {};
