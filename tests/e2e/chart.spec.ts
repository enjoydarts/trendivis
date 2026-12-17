import { expect, test } from '@playwright/test';

test('keeps chart panes readable and lets keyboard users inspect complete timeframes', async ({
	page
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/signals?market=JP');
	await page.getByRole('row').filter({ hasText: '706A' }).first().getByRole('link').click();
	const chart = page.getByRole('img', { name: 'Daily price chart' });
	await expect(chart.locator('canvas').first()).toBeVisible();
	await expect(page.getByText('Kogane Instruments', { exact: false })).toBeVisible();
	expect((await chart.boundingBox())?.height).toBeGreaterThan(460);
	const volume = page.getByText('Volume', { exact: true });
	const rsi = page.getByText('RSI (14)', { exact: true });
	const macd = page.getByText('MACD histogram', { exact: true });
	await expect(volume).toBeVisible();
	await expect(rsi).toBeVisible();
	await expect(macd).toBeVisible();
	const volumeY = (await volume.boundingBox())?.y ?? 0;
	const rsiY = (await rsi.boundingBox())?.y ?? 0;
	expect(rsiY - volumeY).toBeGreaterThan(40);
	expect(((await macd.boundingBox())?.y ?? 0) - rsiY).toBeGreaterThan(40);
	await expect(page.getByRole('link', { name: 'TradingView Lightweight Charts™' })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

	const session = page.getByRole('slider', { name: 'Inspect a chart session' });
	await session.focus();
	await session.press('End');
	await expect(session).toHaveAttribute('aria-valuetext', /^2026-02-25, Close /);
	const latestDaily = await session.getAttribute('aria-valuetext');
	await session.press('Home');
	await expect(session).not.toHaveAttribute('aria-valuetext', latestDaily ?? '');
	await session.press('End');
	await expect(session).toHaveAttribute('aria-valuetext', latestDaily ?? '');

	await page.getByRole('button', { name: 'Weekly' }).click();
	await expect(page.getByRole('button', { name: 'Weekly' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	await expect(
		page.getByRole('img', { name: 'Weekly price chart' }).locator('canvas').first()
	).toBeVisible();
	await expect(session).not.toHaveAttribute('aria-valuetext', latestDaily ?? '');

	await page.getByRole('button', { name: 'Monthly' }).click();
	await expect(page.getByRole('button', { name: 'Monthly' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	const monthlyPlot = page
		.getByRole('img', { name: 'Monthly price chart' })
		.locator('canvas')
		.first();
	await expect(monthlyPlot).toBeVisible();
	await session.focus();
	await page.mouse.move(0, 0);
	await session.press('Home');
	await expect(session).toHaveValue('0');
	await session.press('End');
	await expect(session).toHaveAttribute('aria-valuetext', /^2026-01-30, Close /);
	const plotWidth = (await monthlyPlot.boundingBox())!.width;
	await page.setViewportSize({ width: 480, height: 844 });
	await expect
		.poll(async () => (await monthlyPlot.boundingBox())?.width ?? 0)
		.toBeGreaterThan(plotWidth);
	await expect(session).toHaveAttribute('aria-valuetext', /^2026-01-30, Close /);

	await page.getByRole('button', { name: 'Open menu' }).click();
	await page.getByRole('button', { name: '日本語' }).click();
	await expect(page.getByRole('heading', { level: 1, name: '706A' })).toBeVisible();
	await expect(page.getByText('光金計器', { exact: false })).toBeVisible();
	await expect(
		page.getByRole('img', { name: '日足価格チャート' }).locator('canvas').first()
	).toBeVisible();
});
