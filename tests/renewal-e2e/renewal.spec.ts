import { expect, test } from '@playwright/test';

test('daily brief opens evidence, saves a five-session observation and brings the result back home', async ({
	page
}, testInfo) => {
	const sizes = [
		{ width: 1440, height: 960, name: 'desktop' },
		{ width: 390, height: 844, name: 'mobile-390' },
		{ width: 360, height: 800, name: 'mobile-360' }
	];
	for (const [index, size] of sizes.entries()) {
		await page.setViewportSize(size);
		await page.goto('/today');
		await expect(
			page.getByRole('heading', { name: '今日のマーケット', exact: true })
		).toBeVisible();
		for (const name of ['今日起きた変化', 'この動きの読み方']) {
			const card = page.locator('.panel').filter({ has: page.getByRole('heading', { name }) });
			await expect(card).toBeVisible();
			await expect(card).toHaveCSS('border-top-width', '1px');
			await expect(card).toHaveCSS('border-radius', '12px');
		}
		const marketDetails = page.getByRole('region', { name: '市場の詳しい内訳・取得状況' });
		await expect(marketDetails.locator('.market-card.panel')).toHaveCount(2);
		await expect(marketDetails.getByRole('heading', { name: '日本市場' })).toBeVisible();
		await expect(marketDetails.getByRole('heading', { name: '米国市場' })).toBeVisible();
		const grid = await marketDetails.locator('.market-grid').boundingBox();
		const caption = await marketDetails.locator('.market-caption').boundingBox();
		expect(caption!.y, `${size.name}: update caption must clear the market cards`).toBeGreaterThan(
			grid!.y + grid!.height
		);
		const dimensions = await page.evaluate(() => [
			document.documentElement.scrollWidth,
			innerWidth
		]);
		expect(dimensions[0]!, size.name).toBeLessThanOrEqual(dimensions[1]!);
		await page.screenshot({
			path: testInfo.outputPath(`today-${size.name}.png`),
			fullPage: true
		});
		const firstViewportAction = await page.evaluate(() => {
			const candidates = [...document.querySelectorAll('a')].filter(
				(link) => link.classList.contains('review') || /チャートで確認/.test(link.textContent ?? '')
			);
			return candidates.some((link) => {
				const rect = link.getBoundingClientRect();
				const bottom = document.querySelector('.research-bottom-nav')?.getBoundingClientRect();
				return (
					rect.width > 0 &&
					rect.height > 0 &&
					rect.top >= 0 &&
					rect.bottom <= (bottom?.height ? bottom.top : innerHeight)
				);
			});
		});
		expect(
			firstViewportAction,
			`${size.name}: first change or review entry should be above the fold`
		).toBe(true);
		await page.getByRole('link', { name: 'データ状況', exact: true }).click();
		await expect(page).toHaveURL(/#market-details$/);
		const detailHeading = marketDetails.getByRole('heading', { level: 2 }).first();
		await expect(detailHeading).toBeInViewport();
		if (size.width < 768) {
			const topbar = await page.locator('.research-topbar').boundingBox();
			const heading = await detailHeading.boundingBox();
			expect(heading!.y, `${size.name}: the fixed header must clear the anchor`).toBeGreaterThan(
				topbar!.y + topbar!.height
			);
		}
		const action = page.getByRole('link', { name: 'チャートで確認' }).first();
		await action.click();
		await expect(page).toHaveURL(/event=[a-f0-9]{64}/);
		await expect(page.getByText('日足の判定', { exact: false })).toBeVisible();
		await page.screenshot({
			path: testInfo.outputPath(`evidence-${size.name}.png`),
			fullPage: true
		});
		if (index === 0) {
			const evidenceUrl = page.url();
			await page.getByRole('link', { name: 'この指標の読み方', exact: true }).click();
			await expect(page.getByRole('heading', { name: '学習ガイド', level: 1 })).toBeVisible();
			await page.getByRole('link', { name: '見ていた銘柄に戻る' }).click();
			expect(new URL(page.url()).searchParams.get('event')).toEqual(
				new URL(evidenceUrl).searchParams.get('event')
			);
			await page.getByRole('button', { name: '5取引日後に振り返る' }).click();
			await expect(page).toHaveURL(/\/review\/[0-9a-f-]+\?saved=1$/);
			await expect(page.getByRole('status')).toContainText('観察を保存しました');
			await page.getByRole('button', { name: '合成データで期限後を試す' }).click();
			await expect(page.getByText('終値 -3.92%', { exact: false })).toBeVisible();
		} else {
			await page.goto('/today');
			await page
				.getByRole('link', { name: '判定を確認', exact: false })
				.or(page.locator('a.review'))
				.first()
				.click();
		}
		await expect(page.getByRole('heading', { name: '期限ごとの結果' })).toBeVisible();
		await page.getByText('その後の値動きを見る', { exact: true }).click();
		await expect(page.getByRole('table', { name: '観察の確定終値と条件' })).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true
		);
		await page.screenshot({
			path: testInfo.outputPath(`review-${size.name}.png`),
			fullPage: true
		});
	}
	await page.getByRole('button', { name: 'この期限を確認済みにする' }).click();
	await page.goto('/today');
	await expect(page.getByRole('heading', { name: '振り返れるようになりました' })).toHaveCount(0);
});

test('research, workbench and settings share a responsive page frame', async ({
	page
}, testInfo) => {
	const routes = [
		'/today',
		'/discover',
		'/discover?view=changes',
		'/saved',
		'/markets',
		'/markets?market=US',
		'/compare',
		'/compare?symbols=7001,MPLH',
		'/learn',
		'/review',
		'/review?tab=models',
		'/review?tab=digest',
		'/companies/demo-jp-a?market=JP',
		'/?legacy=1',
		'/signals',
		'/analysis',
		'/connections'
	];

	for (const { width, theme } of [
		{ width: 1440, theme: 'light' },
		{ width: 820, theme: 'light' },
		{ width: 360, theme: 'light' },
		{ width: 360, theme: 'dark' }
	]) {
		await page.setViewportSize({ width, height: 900 });
		const colorScheme = await page.request.post('/preferences', {
			headers: { origin: 'http://127.0.0.1:4321' },
			form: { theme, returnTo: '/today' },
			maxRedirects: 0
		});
		expect(colorScheme.status()).toBe(303);
		for (const path of routes) {
			await test.step(`${theme}, ${width}px ${path}`, async () => {
				const response = await page.goto(path);
				expect(response?.status()).toBe(200);
				const main = page.locator('main.workspace-content');
				await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
				await expect(main.locator('.panel').first()).toBeVisible();
				await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
				await expect(page.getByRole('link', { name: 'Trendivis', exact: true })).toBeVisible();
				expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
					true
				);
				if (['/discover', '/review', '/connections'].includes(path)) {
					await page.screenshot({
						path: testInfo.outputPath(`${path.slice(1)}-${theme}-${width}.png`)
					});
				}
			});
		}
	}
});
