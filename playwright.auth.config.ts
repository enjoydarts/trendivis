import { defineConfig } from '@playwright/test';
import process from 'node:process';

export default defineConfig({
	testDir: './tests/auth-e2e',
	outputDir: 'test-results/auth',
	use: { channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
	workers: 1
});
