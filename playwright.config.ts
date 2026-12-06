import { defineConfig } from '@playwright/test';
import process from 'node:process';

const url = 'http://127.0.0.1:4317';

export default defineConfig({
	testDir: './tests/e2e',
	use: { baseURL: url, channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
	webServer: {
		command: 'pnpm db:migrate && pnpm dev --port 4317 --strictPort',
		url,
		timeout: 90_000
	}
});
