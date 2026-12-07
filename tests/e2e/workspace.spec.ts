import { expect, test } from '@playwright/test';
import axe from 'axe-core';

test('runs an offline market scan and opens a signal with its evidence, chart, and outcomes', async ({
	page
}) => {
	await page.goto('/');
	await expect(page.getByText('Synthetic data', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Run scan' }).click();
	await expect(page.getByRole('status')).toContainText('Scan completed');

	await page.getByRole('link', { name: 'Japan', exact: true }).click();
	await expect(page).toHaveURL(/market=JP/);
	await page.getByRole('link', { name: 'View all signals' }).click();
	await expect(page).toHaveURL(/\/signals\?market=JP/);
	await expect(page.getByRole('heading', { name: 'Signals', exact: true })).toBeVisible();
	const rows = page.getByRole('table').getByRole('row');
	await expect(rows).not.toHaveCount(1);
	await rows.nth(1).getByRole('link').click();

	await expect(page.getByRole('heading', { name: 'Score breakdown' })).toBeVisible();
	await expect(page.getByRole('img', { name: 'Daily price chart' })).toBeVisible();
	await page.getByRole('button', { name: 'Weekly' }).click();
	await expect(page.getByRole('img', { name: 'Weekly price chart' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Notification preview' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Outcome evaluation' })).toBeVisible();
});

test('persists language and theme, and supports the mobile navigation drawer', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/');
	await page.getByRole('button', { name: 'Open menu' }).click();
	await page.getByRole('button', { name: '日本語' }).click();
	await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
	await expect(page.getByText('架空データ', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'メニューを開く' }).click();
	await page.getByRole('button', { name: 'ライトテーマ' }).click();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('supports keyboard entry and passes automated WCAG AA checks across themes', async ({
	page
}) => {
	await page.addInitScript({ content: axe.source });
	await page.goto('/');
	await page.keyboard.press('Tab');
	await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page.locator('main')).toBeFocused();

	async function audit() {
		const violations = await page.evaluate(async () => {
			const browserAxe: typeof axe = Reflect.get(window, 'axe');
			const result = await browserAxe.run({
				runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }
			});
			return result.violations.map(({ id, nodes }) => ({
				id,
				nodes: nodes.map(({ target }) => target)
			}));
		});
		expect(violations).toEqual([]);
	}

	await audit();
	await page.getByRole('button', { name: 'Light theme' }).click();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
	await audit();
	await page.getByRole('link', { name: 'View all signals' }).click();
	await audit();
	await page.getByRole('table').getByRole('row').nth(1).getByRole('link').click();
	await audit();
});
