import type { Workbench } from './lib/server/workbench.ts';
import type { Locale, Theme } from './lib/server/preferences.ts';

declare global {
	namespace App {
		interface Locals {
			workbench: Workbench;
			locale: Locale;
			theme: Theme;
		}

		interface PageData {
			locale: Locale;
			theme: Theme;
		}

		interface Platform {
			env: Cloudflare.Env;
		}
	}
}

export {};
