import { defineConfig } from '@playwright/test';
import process from 'node:process';

const url = 'http://127.0.0.1:4321';

export default defineConfig({
	testDir: './tests/renewal-e2e',
	outputDir: 'test-results/renewal',
	testMatch: 'renewal.spec.ts',
	use: { baseURL: url, channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
	webServer: {
		command:
			'insights_dir=$(mktemp -d "${TMPDIR:-/tmp}/trendivis-renewal-e2e.XXXXXX") && touch "$insights_dir/empty.env" && trap \'rm -rf "$insights_dir"\' EXIT && node apps/web/node_modules/wrangler/bin/wrangler.js d1 migrations apply DB --local --persist-to "$insights_dir/persist" --config apps/web/wrangler.jsonc && cd apps/web && node_modules/.bin/vite build && node node_modules/wrangler/bin/wrangler.js dev --local --ip 127.0.0.1 --port 4321 --persist-to "$insights_dir/persist" --config wrangler.jsonc --var INSIGHTS_MODE:demo --var RENEWAL_HOME:enabled --env-file "$insights_dir/empty.env" --show-interactive-dev-session=false',
		url,
		timeout: 120_000
	}
});
