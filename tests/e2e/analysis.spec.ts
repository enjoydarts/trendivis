import { expect, test } from '@playwright/test';

test('shows an unpublished session and restores saved screening rules without a worker', async ({
	page
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/analysis?market=JP&session=2000-01-01');
	await expect(page.getByRole('heading', { level: 1, name: 'Analysis' })).toBeVisible();
	await expect(
		page.getByText('No completed analysis has been published.', { exact: false })
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Run backtest' })).toBeDisabled();

	const screening = page.locator('details').filter({ hasText: 'Screening rules' });
	await screening.locator('summary').click();
	await page.getByRole('button', { name: 'Use score ≥ 80 example' }).click();
	const rule = page.getByRole('textbox', { name: 'Screening rules' });
	await expect(rule).toHaveValue(/"field":"score","op":"gte","value":80/);
	await page.getByRole('textbox', { name: 'Saved screen name' }).fill('Playwright score screen');
	await page.getByRole('button', { name: 'Save screen' }).click();
	await expect(page.getByRole('status')).toHaveText('Screen saved.');

	await page
		.getByRole('combobox', { name: 'Saved screen', exact: true })
		.selectOption('Playwright score screen');
	await expect(rule).toHaveValue(/"field":"score","op":"gte","value":80/);
	await page.getByRole('button', { name: 'Apply filters' }).first().click();
	await expect(page).toHaveURL(/screenName=Playwright\+score\+screen/);
	await expect(rule).toHaveValue(/"field":"score","op":"gte","value":80/);

	await page.getByRole('button', { name: 'Open menu' }).click();
	await page.getByRole('button', { name: '日本語' }).click();
	await expect(page.getByRole('heading', { level: 1, name: '分析' })).toBeVisible();
	await expect(page.getByText('公開済みの分析結果がありません。', { exact: false })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
