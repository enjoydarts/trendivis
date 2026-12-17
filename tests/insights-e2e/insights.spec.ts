import { expect, test } from '@playwright/test';

test('aligns the Japan and US breadth bars even with different note lengths', async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 900 });
	await page.goto('/today?market=ALL');
	const bars = page.locator('.market-grid .market-body .plot.breadth');
	await expect(bars).toHaveCount(2);
	await page
		.locator('.market-grid .coverage-note')
		.first()
		.evaluate((note) => {
			note.append(' 比較できなかった銘柄についての追加情報です。'.repeat(12));
		});
	for (const width of [768, 1024, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		const jp = await bars.first().boundingBox();
		const us = await bars.last().boundingBox();
		expect(jp).not.toBeNull();
		expect(us).not.toBeNull();
		expect(Math.abs(jp!.y - us!.y)).toBeLessThan(1);
	}
	await page.setViewportSize({ width: 390, height: 844 });
	const jp = await bars.first().boundingBox();
	const us = await bars.last().boundingBox();
	expect(us!.y).toBeGreaterThan(jp!.y + jp!.height);
});

test('settings and other routes switch between research and the workbench', async ({ page }) => {
	async function expectNoHorizontalOverflow() {
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
	}

	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto('/today');
	await expect(page.getByRole('heading', { level: 1, name: 'マーケット概況' })).toBeVisible();
	const desktopSettings = page.getByRole('button', { name: '設定・その他' });
	await desktopSettings.click();
	const settingsDialog = page.getByRole('dialog', { name: '設定・その他' });
	await expect(settingsDialog).toBeVisible();
	await settingsDialog.getByRole('link', { name: 'データ接続' }).click();
	await expect(page).toHaveURL(/\/connections$/);
	await expect(page.locator('.research-sidebar button[aria-current="location"]')).toBeVisible();
	await page.getByRole('button', { name: '設定・その他' }).click();
	await page
		.getByRole('dialog', { name: '設定・その他' })
		.getByRole('link', { name: '従来のダッシュボード' })
		.click();
	await expect(page).toHaveURL(/\/\?legacy=1$/);
	await expect(page.locator('.research-sidebar button[aria-current="location"]')).toBeVisible();
	await page.getByRole('link', { name: '概況' }).click();
	await expect(page).toHaveURL(/\/today$/);
	await expect(page.getByRole('heading', { level: 1, name: 'マーケット概況' })).toBeVisible();

	await page.setViewportSize({ width: 360, height: 800 });
	await expect(page.getByRole('button', { name: 'その他', exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'その他', exact: true }).click();
	const mobileSettings = page.getByRole('dialog', { name: '設定・その他' });
	await expect(mobileSettings).toBeVisible();
	await mobileSettings.getByRole('link', { name: 'データ接続' }).click();
	await expect(page).toHaveURL(/\/connections$/);
	await expect(page.getByRole('button', { name: 'その他', exact: true })).toHaveAttribute(
		'aria-current',
		'location'
	);
	await expectNoHorizontalOverflow();
	await page.getByRole('button', { name: 'その他', exact: true }).click();
	await page
		.getByRole('dialog', { name: '設定・その他' })
		.getByRole('link', { name: '従来のダッシュボード' })
		.click();
	await expect(page).toHaveURL(/\/\?legacy=1$/);
	await expect(page.getByRole('button', { name: 'その他', exact: true })).toHaveAttribute(
		'aria-current',
		'location'
	);
	await expectNoHorizontalOverflow();
	await page.getByRole('link', { name: '概況' }).click();
	await expect(page).toHaveURL(/\/today$/);
	await expect(page.getByRole('heading', { level: 1, name: 'マーケット概況' })).toBeVisible();
	await expectNoHorizontalOverflow();
});

test('hides missing dividend yield while retaining zero and the selected-filter reason', async ({
	page
}) => {
	await page.goto('/discover?market=JP&q=7006');
	const noYield = page.locator('.company-row').filter({ hasText: '7006' });
	await expect(noYield).toBeVisible();
	await expect(noYield.getByText('実績配当利回り', { exact: true })).toHaveCount(0);
	await noYield.getByRole('button', { name: /気になるに保存/ }).click();
	await expect(noYield.getByRole('status')).toHaveText('気になる会社に保存しました。');

	await page.goto('/saved');
	const savedNoYield = page.locator('.saved-company').filter({ hasText: '7006' });
	await expect(savedNoYield).toBeVisible();
	await expect(
		savedNoYield.locator('.quick-metrics').getByText('実績配当利回り', { exact: true })
	).toHaveCount(0);

	await page.goto('/discover?market=JP&q=7006&goals=D');
	await expect(page.getByRole('checkbox', { name: /配当実績/ })).toBeChecked();
	const unknown = page.getByRole('complementary', { name: '判定できなかった条件' });
	await expect(unknown.getByText('配当実績', { exact: true })).toBeVisible();
	await expect(unknown.getByText('対象期間の配当または終値が不足')).toBeVisible();

	await page.goto('/discover?market=JP&q=7007');
	const zeroYield = page.locator('.company-row').filter({ hasText: '7007' });
	await expect(zeroYield).toBeVisible();
	await expect(zeroYield.getByText('実績配当利回り', { exact: true })).toBeVisible();
	await expect(zeroYield.getByText('0%', { exact: true })).toBeVisible();
});

test('searches both markets, saves independently, and fits a mobile viewport', async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 800 });
	const requests: { method: string; pathname: string }[] = [];
	page.on('request', (request) => {
		const url = new URL(request.url());
		requests.push({ method: request.method(), pathname: url.pathname });
	});

	async function expectNoHorizontalOverflow() {
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
	}

	await page.goto('/today');
	await page.getByRole('button', { name: '銘柄を検索' }).click();
	const mobileSearchDialog = page.getByRole('dialog', { name: '銘柄を検索' });
	await expect(mobileSearchDialog).toBeVisible();
	const mobileSearchbox = mobileSearchDialog.getByRole('searchbox', {
		name: '会社名・コード・ティッカー'
	});
	await expect(mobileSearchbox).toBeFocused();
	await expectNoHorizontalOverflow();
	await page.keyboard.press('Escape');
	await expect(mobileSearchDialog).not.toBeVisible();

	await page.setViewportSize({ width: 1280, height: 900 });
	const desktopSearchbox = page.getByRole('searchbox', {
		name: '会社名・コード・ティッカーで検索'
	});
	await page.keyboard.press('Control+k');
	await expect(desktopSearchbox).toBeFocused();
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 360, height: 800 });

	await page.goto('/today');
	await expect(page.getByRole('heading', { level: 1, name: 'マーケット概況' })).toBeVisible();
	await expect(page.getByText('日本', { exact: true }).first()).toBeVisible();
	await expect(page.getByText('米国', { exact: true }).first()).toBeVisible();
	await expect(page.getByText('架空データ', { exact: true })).toHaveCount(1);
	await expect(page.getByText('架空データ', { exact: true })).toBeVisible();
	await expect(page.getByText(/前日比を計算できた銘柄/).first()).toBeVisible();
	await expect(page.locator('.market-body canvas').first()).toBeVisible();
	await expectNoHorizontalOverflow();

	await page.goto('/discover?market=ALL');
	const unifiedList = page.locator('.company-list');
	await expect(unifiedList).toHaveCount(1);
	await expect(unifiedList.getByRole('link', { name: '蒼波部品', exact: true })).toBeVisible();
	await expect(unifiedList.getByRole('link', { name: 'Maple Harbor', exact: true })).toBeVisible();
	await expect(unifiedList.locator('.company-row').filter({ hasText: '蒼波部品' })).toContainText(
		'日本株'
	);
	await expect(
		unifiedList.locator('.company-row').filter({ hasText: 'Maple Harbor' })
	).toContainText('米国株');
	await expectNoHorizontalOverflow();

	await page.goto('/discover?market=JP');
	await page.getByText('予算', { exact: true }).click();
	await page.getByText('配当実績', { exact: true }).click();
	await expect(page.getByRole('checkbox', { name: /予算/ })).toBeChecked();
	await expect(page.getByRole('checkbox', { name: /配当実績/ })).toBeChecked();
	await page.getByText('条件を調整', { exact: true }).click();
	await page.getByRole('spinbutton', { name: '円での予算' }).fill('100000');
	await page.getByRole('button', { name: '条件を適用' }).click();

	const japanCandidate = page.locator('.company-row').filter({ hasText: '蒼波部品' });
	await expect(japanCandidate).toBeVisible();
	await expect(japanCandidate).toContainText('3.5%');
	await expectNoHorizontalOverflow();
	await japanCandidate.getByRole('link', { name: '会社を見る' }).click();
	await expect(page.getByRole('heading', { level: 1, name: '蒼波部品' })).toBeVisible();
	await expect(page.getByRole('heading', { name: '条件に合った理由' })).toBeVisible();
	const technicalIndicators = page.locator('.technical-analysis');
	await expect(technicalIndicators.getByRole('heading', { name: 'テクニカル指標' })).toBeVisible();
	const indicatorValues = technicalIndicators.locator('.technical-metrics');
	await expect(indicatorValues.getByText('SMA 20', { exact: true })).toBeVisible();
	await expect(indicatorValues.getByText('RSI 14', { exact: true })).toBeVisible();
	const metricTiles = indicatorValues.locator('.technical-metric');
	await expect(metricTiles.getByRole('button', { name: /の解説$/ })).toHaveCount(
		await metricTiles.count()
	);
	const smaHelp = indicatorValues.getByRole('button', { name: 'SMA 20の解説' });
	const smaPopover = page.getByRole('dialog', { name: 'SMA 20の解説' });
	await expect(smaPopover).toBeHidden();
	await smaHelp.press('Enter');
	await expect(smaPopover.getByText('見方', { exact: true })).toBeVisible();
	await expect(smaPopover.getByText('表示値', { exact: true })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(smaPopover).toBeHidden();
	const priceHistory = page.locator('#price-analysis');
	const selectIndicator = priceHistory.getByRole('combobox', {
		name: /チャートに.*指標/
	});
	const plot = priceHistory.getByRole('img', { name: /終値の推移/ });
	await expect(priceHistory.locator('.chart-visual .chart')).toHaveCount(1);
	await expect(technicalIndicators.locator('canvas')).toHaveCount(0);
	await expect(
		priceHistory.getByRole('button', { name: 'ローソク足', exact: true })
	).toBeDisabled();
	await expect(plot).toHaveAttribute('aria-label', /SMA 20/);
	const week = priceHistory.getByRole('button', { name: '週足', exact: true });
	await week.click();
	await expect(week).toHaveAttribute('aria-pressed', 'true');
	await expect(plot).toHaveAttribute('aria-label', /週足の終値の推移.*SMA 20/);
	await priceHistory.getByRole('button', { name: '日足', exact: true }).click();
	await expect(plot.locator('canvas').first()).toBeVisible();
	const mainPaneCanvasCount = await plot.locator('canvas').count();
	await selectIndicator.selectOption('rsi14');
	await expect(plot).toHaveAttribute('aria-label', /RSI 14/);
	await expect(plot).toHaveClass(/indicator-pane/);
	await expect.poll(() => plot.locator('canvas').count()).toBeGreaterThan(mainPaneCanvasCount);
	const chartPageUrl = page.url();
	const rsiGuideToggle = priceHistory.getByRole('button', { name: /RSI.*読み方/ });
	const plotFrame = () =>
		plot.evaluate((element) => {
			const rect = element.getBoundingClientRect();
			return { top: rect.top + window.scrollY, height: rect.height };
		});
	const plotBeforeHelp = await plotFrame();
	await rsiGuideToggle.press('Enter');
	const rsiGuide = page.getByRole('dialog', { name: /RSI.*読み方/ });
	await expect(rsiGuide.getByText('現在の値', { exact: true })).toBeVisible();
	await expect(rsiGuide.getByText('状態', { exact: true })).toBeVisible();
	const helpBounds = await rsiGuide.boundingBox();
	expect(helpBounds).not.toBeNull();
	expect(helpBounds!.x).toBeGreaterThanOrEqual(0);
	expect(helpBounds!.x + helpBounds!.width).toBeLessThanOrEqual(360);
	expect(await plotFrame()).toEqual(plotBeforeHelp);
	await expect(page).toHaveURL(chartPageUrl);
	await expectNoHorizontalOverflow();
	await page.keyboard.press('Escape');
	await expect(rsiGuide).toBeHidden();
	await selectIndicator.selectOption('sma20');
	await expect(plot).toHaveAttribute('aria-label', /SMA 20/);
	await expect(plot).not.toHaveClass(/indicator-pane/);
	await expect(plot.locator('canvas')).toHaveCount(mainPaneCanvasCount);
	await expect(priceHistory.getByRole('button', { name: /SMA 20.*読み方/ })).toBeVisible();
	await expect(rsiGuideToggle).toHaveCount(0);
	await selectIndicator.selectOption('sma200');
	await expect(plot).toHaveAttribute('aria-label', /SMA 200/);
	await expect(plot.locator('canvas')).toHaveCount(mainPaneCanvasCount);
	await selectIndicator.selectOption('sma20');
	const modeSwitch = page.getByRole('group', { name: '株価チャートの表示モード' });
	await expect(modeSwitch).toHaveCount(1);
	expect(
		await modeSwitch.evaluate((element) =>
			Boolean(
				element.compareDocumentPosition(document.getElementById('price-analysis')!) &
				Node.DOCUMENT_POSITION_FOLLOWING
			)
		)
	).toBe(true);
	const simpler = modeSwitch.getByRole('button', { name: 'やさしく', exact: true });
	const detailed = modeSwitch.getByRole('button', { name: '詳しく', exact: true });
	const archiveMonth = priceHistory.getByRole('combobox', { name: '月別に表示する月' });
	const archiveHeading = priceHistory.getByText('年・月を指定', { exact: true });
	await expect(simpler).toHaveAttribute('aria-pressed', 'true');
	const [simpleBox, detailedBox] = await Promise.all([
		simpler.boundingBox(),
		detailed.boundingBox()
	]);
	expect(simpleBox).not.toBeNull();
	expect(detailedBox).not.toBeNull();
	expect(Math.abs(simpleBox!.y - detailedBox!.y)).toBeLessThan(1);
	expect(Math.abs(simpleBox!.x + simpleBox!.width - detailedBox!.x)).toBeLessThanOrEqual(2);
	await expect(archiveMonth).toBeHidden();
	await expect(archiveHeading).toBeHidden();
	await expect(indicatorValues.getByText('指数移動平均（12日）', { exact: true })).toBeHidden();
	const beforeModeChange = page.url();
	await detailed.press('Enter');
	await expect(detailed).toHaveAttribute('aria-pressed', 'true');
	await expect(archiveHeading).toBeVisible();
	await expect(archiveMonth).toBeVisible();
	await expect(indicatorValues.getByText('指数移動平均（12日）', { exact: true })).toBeVisible();
	await expect(priceHistory.locator('.chart-visual .chart')).toHaveCount(1);
	await expect(technicalIndicators.locator('canvas')).toHaveCount(0);
	const emaHelp = indicatorValues.getByRole('button', { name: '指数移動平均（12日）の解説' });
	await emaHelp.click();
	const emaPopover = page.getByRole('dialog', { name: '指数移動平均（12日）の解説' });
	await expect(emaPopover.getByText('見方', { exact: true })).toBeVisible();
	await emaPopover.getByRole('button', { name: 'ガイドを閉じる' }).click();
	await expect(selectIndicator).toHaveValue('sma20');
	await expect(page).toHaveURL(beforeModeChange);
	await simpler.click();
	await expect(archiveMonth).toBeHidden();
	await expect(indicatorValues.getByText('指数移動平均（12日）', { exact: true })).toBeHidden();
	await expect(
		page
			.getByRole('img', { name: /終値の推移/ })
			.locator('canvas')
			.first()
	).toBeVisible();
	await expect(page.getByText('該当', { exact: true })).toHaveCount(2);
	await page.getByRole('button', { name: '1か月', exact: true }).click();
	await expect(page).toHaveURL(/period=1m/);
	await expect(indicatorValues.getByText('SMA 50', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: '1年', exact: true }).click();
	await expect(page).toHaveURL(/period=1y/);
	await expect(page.getByRole('button', { name: '1年', exact: true })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	await expect(page.getByText(/確認できた終値/)).toBeVisible();
	await detailed.click();
	await page.getByRole('button', { name: '10年前' }).click();
	await expect(page).toHaveURL(/year=2016/);
	await archiveMonth.selectOption('1');
	await expect(page).toHaveURL(/month=1(?:&|$)/);
	await expect(page.getByText('2016年1月', { exact: true })).toBeVisible();
	await expect(page.getByText(/価格履歴はまだありません/)).toBeVisible();
	const archiveUrl = page.url();
	await simpler.click();
	await expect(archiveMonth).toBeHidden();
	await expect(page).toHaveURL(archiveUrl);
	await expect(page.getByText('2016年1月', { exact: true })).toBeVisible();
	await expect(priceHistory.getByRole('button', { name: '1年', exact: true })).toBeVisible();
	await priceHistory.getByRole('button', { name: '直近1年に戻す' }).click();
	await expect(page).toHaveURL(/period=1y/);
	expect(new URL(page.url()).searchParams.has('year')).toBe(false);
	await expectNoHorizontalOverflow();
	await page.getByRole('link', { name: /会社を探す/ }).click();
	await expect(page).toHaveURL(/\/discover\?/);
	const restoredSearch = new URL(page.url());
	expect(restoredSearch.pathname).toBe('/discover');
	expect(restoredSearch.searchParams.get('market')).toBe('JP');
	expect(restoredSearch.searchParams.getAll('goals').flatMap((value) => value.split(','))).toEqual([
		'B',
		'D'
	]);
	expect(restoredSearch.searchParams.get('budgetYen')).toBe('100000');
	await expect(page.getByRole('checkbox', { name: /予算/ })).toBeChecked();
	await expect(page.getByRole('checkbox', { name: /配当実績/ })).toBeChecked();
	await expect(page.locator('.company-row').filter({ hasText: '蒼波部品' })).toBeVisible();
	await page
		.locator('.company-row')
		.filter({ hasText: '蒼波部品' })
		.getByRole('link', { name: '会社を見る' })
		.click();
	await expect(page.getByRole('heading', { level: 1, name: '蒼波部品' })).toBeVisible();
	await page.getByRole('button', { name: '＋ 気になる' }).click();
	await expect(page.locator('.heading-actions').getByRole('status')).toHaveText(
		'気になる会社に保存しました。'
	);
	await expect(page.getByRole('heading', { name: '条件に合った理由' })).toBeVisible();
	await expect(page.getByText('該当', { exact: true })).toHaveCount(2);

	await page.goto('/saved');
	const japanSaved = page.locator('.saved-company').filter({ hasText: '蒼波部品' });
	await expect(japanSaved).toBeVisible();
	await japanSaved.getByLabel('自分のメモ').fill('次の決算で営業利益率を確認');
	await japanSaved.getByRole('button', { name: 'メモを保存' }).click();
	await expect(page.getByRole('status')).toContainText('メモを保存しました');
	await expectNoHorizontalOverflow();

	await page.goto('/discover?market=JP&goals=B&goals=D&budgetYen=100000');
	await page.getByRole('link', { name: '米国', exact: true }).click();
	await expect(page).toHaveURL(/market=US/);
	await expect(page).toHaveURL(/goals=B/);
	await expect(page).toHaveURL(/goals=D/);
	await expect(page).toHaveURL(/budgetYen=100000/);
	const usCandidate = page.locator('.company-row').filter({ hasText: 'Maple Harbor' });
	await expect(usCandidate).toBeVisible();
	await expect(usCandidate).toContainText('18,000');
	await expectNoHorizontalOverflow();
	await page.getByRole('link', { name: '日米両方', exact: true }).click();
	await expect(page).toHaveURL(/market=ALL/);
	await expect(page.getByRole('heading', { name: '検索結果', exact: true })).toBeVisible();
	await expect(page.locator('.company-list')).toHaveCount(1);
	await expect(usCandidate).toBeVisible();
	await page.getByText('条件を調整', { exact: true }).click();
	await page.getByRole('spinbutton', { name: '円での予算' }).fill('17999');
	await page.getByRole('button', { name: '条件を適用' }).click();
	await expect(usCandidate).toHaveCount(0);
	await page.getByRole('spinbutton', { name: '円での予算' }).fill('100000');
	await page.getByRole('button', { name: '条件を適用' }).click();
	await expect(usCandidate).toBeVisible();
	await usCandidate.getByRole('link', { name: '会社を見る' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Maple Harbor' })).toBeVisible();
	await expect(page.getByText(/1 USD = .+150/)).toBeVisible();
	await page.getByRole('button', { name: '＋ 気になる' }).click();
	await expect(page.locator('.heading-actions').getByRole('status')).toHaveText(
		'気になる会社に保存しました。'
	);

	await page.goto('/saved');
	await expect(
		page.locator('.saved-company').filter({ hasText: '蒼波部品' }).getByLabel('自分のメモ')
	).toHaveValue('次の決算で営業利益率を確認');
	await expect(page.locator('.saved-company').filter({ hasText: 'Maple Harbor' })).toBeVisible();
	await page.reload();
	await expect(
		page.locator('.saved-company').filter({ hasText: '蒼波部品' }).getByLabel('自分のメモ')
	).toHaveValue('次の決算で営業利益率を確認');
	await expectNoHorizontalOverflow();

	const invalidBudget = await page.request.get(
		'/api/v1/insights/companies?market=US&snapshotId=demo-us-20261211-r2&goals=B&budgetYen=100000&budgetUsd=100'
	);
	expect(invalidBudget.status()).toBe(400);
	expect((await invalidBudget.json()).error.code).toBe('invalid_budget');

	const usdEvidence = await page.request.get(
		'/api/v1/insights/evidence/demo-us-20261211-r2:demo-us-a:B?market=US&snapshotId=demo-us-20261211-r2&goals=B&budgetYen=100000'
	);
	expect(usdEvidence.status()).toBe(200);
	const evidence = await usdEvidence.json();
	expect(evidence.formula).toBe('close × 1 × USDJPY ≤ budgetYen');
	expect(evidence.inputs.close).toBe(120);
	expect(evidence.check.value).toBe(18_000);
	expect(evidence.check.threshold).toBe(100_000);

	expect(
		requests.filter(
			({ method, pathname }) =>
				method !== 'GET' &&
				/\/api\/v1\/(market-import|market-splits|private-analysis|runs)(\/|$)/.test(pathname)
		)
	).toEqual([]);
});

test('shows save feedback only next to the company saved in the search results', async ({
	page
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/discover?market=ALL');
	const row = page.locator('#company-demo-us-2');
	const snapshotInput = row.locator('input[name="snapshotId"]');
	const snapshotId = await snapshotInput.inputValue();
	await snapshotInput.evaluate((input) => ((input as HTMLInputElement).value = 'unavailable'));
	await row.getByRole('button', { name: /気になるに保存/ }).click();
	await expect(row.locator('.actions').getByRole('alert')).toBeInViewport();
	await snapshotInput.evaluate(
		(input, value) => ((input as HTMLInputElement).value = value),
		snapshotId
	);
	await row.getByRole('button', { name: /気になるに保存/ }).click();
	await expect(row.locator('.actions').getByRole('alert')).toHaveCount(0);
	const status = row.locator('.actions').getByRole('status');
	await expect(status).toHaveText('気になる会社に保存しました。');
	await expect(status).toBeInViewport();
	await expect(row.getByText('保存済み', { exact: true })).toBeVisible();
	await expect(page.getByText('気になる会社に保存しました。', { exact: true })).toHaveCount(1);
	await expect(
		page.locator('.company-row').filter({ hasText: '蒼波部品' }).getByRole('status')
	).toHaveCount(0);
	await expect
		.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
		.toBe(true);
});

test('pages through a shared Japan and US result set and searches US tickers from the header', async ({
	page
}) => {
	await page.goto('/discover?market=ALL');
	const results = page.getByRole('region', { name: '検索結果', exact: true });
	await expect(results).toHaveClass(/\bpanel\b/);
	const list = results.locator('.company-list');
	const rows = list.locator('.company-row');
	const pager = results.getByRole('navigation', { name: '検索結果のページ送り' });
	await expect(pager).toHaveCount(1);
	await expect(rows).toHaveCount(25);
	await expect(rows.first().locator('.market-label')).toHaveText('日本株');
	await expect(rows.nth(1).locator('.market-label')).toHaveText('米国株');
	await expect(pager).toContainText(/1\s*〜\s*25件\s*\/\s*48件/);
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ width: 920, height: viewport.height });
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(920);
	const cardBounds = (await results.boundingBox())!;
	const actions = (await rows.first().getByRole('link', { name: '会社を見る' }).boundingBox())!;
	expect(actions.x + actions.width).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);
	await page.setViewportSize(viewport);
	const first = await rows.evaluateAll((elements) => elements.map((element) => element.id));

	await pager.getByRole('link', { name: /次へ/ }).click();
	await expect(page).toHaveURL(/[?&]page=2(?:&|$)/);
	const secondPage = new URL(page.url());
	expect(secondPage.searchParams.get('page')).toBe('2');
	expect(secondPage.searchParams.get('snapshotJP')).toBe('demo-jp-20261211-r1');
	expect(secondPage.searchParams.get('snapshotUS')).toBe('demo-us-20261211-r2');
	await expect(rows).toHaveCount(23);
	await expect(pager).toContainText(/26\s*〜\s*48件\s*\/\s*48件/);
	const second = await rows.evaluateAll((elements) => elements.map((element) => element.id));
	expect(new Set([...first, ...second]).size).toBe(48);
	const detail = await rows.first().getByRole('link', { name: '会社を見る' }).getAttribute('href');
	const returnTo = new URL(detail!, page.url()).searchParams.get('returnTo');
	expect(new URL(returnTo!, page.url()).searchParams.get('page')).toBe('2');

	await pager.getByRole('link', { name: /前へ/ }).click();
	await expect(rows).toHaveCount(25);
	expect(await rows.evaluateAll((elements) => elements.map((element) => element.id))).toEqual(
		first
	);
	await pager.getByRole('link', { name: /次へ/ }).click();
	await expect(page).toHaveURL(/[?&]page=2(?:&|$)/);
	await page.getByRole('link', { name: '米国', exact: true }).click();
	await expect(page).toHaveURL(/[?&]market=US(?:&|$)/);
	expect(new URL(page.url()).searchParams.has('page')).toBe(false);
	await expect(rows).toHaveCount(24);
	await expect(pager).toHaveCount(0);

	await page.getByRole('link', { name: '日本', exact: true }).click();
	await expect(page).toHaveURL(/[?&]market=JP(?:&|$)/);
	const search = page.getByRole('searchbox', { name: '日米の会社名・コード・ティッカーで検索' });
	await search.fill('MPLH');
	await search.press('Enter');
	await expect(page).toHaveURL(/market=ALL.*q=MPLH/);
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText('Maple Harbor');
	await expect(rows.first().locator('.market-label')).toHaveText('米国株');
	await search.fill('NO-MATCH-TEST');
	await search.press('Enter');
	await expect(results.getByText('条件に合う銘柄がありません')).toBeVisible();
	await expect(results).toContainText('0件が一致');
});

test('company detail expands the price chart when there is no evidence panel', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto('/discover?market=JP&q=7013');
	const company = page.locator('.company-row').filter({ hasText: '木立包装' });
	await expect(company).toBeVisible();
	await company.getByRole('link', { name: '会社を見る' }).click();
	await expect(page.getByRole('heading', { level: 1, name: '木立包装' })).toBeVisible();
	await expect(page.locator('.evidence-panel')).toHaveCount(0);
	const priceGuide = page.getByRole('dialog', { name: 'チャートの読み方', exact: true });
	await expect(priceGuide).toBeHidden();
	const companyPageUrl = page.url();
	await page.getByRole('button', { name: 'チャートの読み方', exact: true }).click();
	await expect(priceGuide.getByText(/横軸は取引日、縦軸は株価/)).toBeVisible();
	await expect(page).toHaveURL(companyPageUrl);
	await page.getByRole('heading', { name: '株価の推移', exact: true }).click();
	await expect(priceGuide).toBeHidden();
	const chartDate = page.locator('#price-analysis').getByRole('slider', {
		name: /^(表示日|Selected date)$/
	});
	await chartDate.press('End');
	const currentChartDate = await chartDate.getAttribute('aria-valuetext');
	await chartDate.press('Home');
	await expect(chartDate).not.toHaveAttribute('aria-valuetext', currentChartDate ?? '');
	const companyGrid = page.locator('.company-grid');
	await expect(companyGrid).not.toHaveClass(/has-evidence/);
	const [gridTracks, contentWidth, chartWidth] = await Promise.all([
		companyGrid.evaluate(
			(element) => getComputedStyle(element).gridTemplateColumns.split(' ').length
		),
		page.locator('.company-content').evaluate((element) => element.getBoundingClientRect().width),
		page.locator('.price-history').evaluate((element) => element.getBoundingClientRect().width)
	]);
	expect(gridTracks).toBe(1);
	expect(Math.abs(contentWidth - chartWidth)).toBeLessThan(2);
});

test('opens market details and compares stored demo series on common sessions', async ({
	page
}) => {
	await page.goto('/markets?market=JP');
	await expect(page.getByRole('heading', { name: 'マーケット', exact: true })).toBeVisible();
	await expect(page.getByRole('heading', { name: '値上がり・値下がりの広がり' })).toBeVisible();
	await page
		.getByRole('navigation', { name: '市場を選ぶ' })
		.getByRole('link', { name: '米国' })
		.click();
	await expect(page).toHaveURL(/market=US/);
	await page.goto('/discover?market=JP');
	await page.getByText('条件を調整', { exact: true }).click();
	await expect(
		page.getByRole('combobox', { name: '市場区分' }).getByRole('option', { name: 'グロース' })
	).toHaveCount(1);
	await page.goto('/discover?market=JP&preset=uptrend');
	await expect(page.locator('.company-list')).toHaveCount(1);
	await expect(page.getByRole('list', { name: '銘柄ごとの抽出理由' })).toHaveCount(0);
	await expect(page.locator('.company-row .discovery-reason').first()).toContainText('25日平均');
	await expect(page.locator('.discovery-reason')).toHaveCount(
		await page.locator('.company-row').count()
	);
	await expect(page.getByRole('link', { name: /^52週高値に近い/ })).toHaveCount(0);
	await expect(page.getByText(/選択中の保存データには52週分の終値履歴がない/)).toBeVisible();

	await page.goto('/compare?symbols=7001,MPLH');
	const comparison = page.getByRole('region', { name: '比較対象' });
	await expect(comparison.getByRole('heading', { name: '期間中の値動き比較' })).toBeVisible();
	await expect(comparison.getByRole('link', { name: /蒼波部品.*7001/ }).first()).toBeVisible();
	await expect(comparison.getByRole('link', { name: /Maple Harbor.*MPLH/ }).first()).toBeVisible();
	await expect(comparison.getByText('共通の比較期間')).toBeVisible();
	await expect(comparison.getByText(/各銘柄の終値を100にそろえます/)).toBeVisible();
	await expect(
		page.getByRole('img', { name: '共通の開始日を100とした株価の比較' }).locator('canvas').first()
	).toBeVisible();
	await expect(page.getByRole('row', { name: /蒼波部品/ })).toBeVisible();
	await expect(page.getByRole('row', { name: /Maple Harbor/ })).toBeVisible();

	await page.goto('/learn');
	await expect(page.getByRole('link', { name: /移動平均/ }).first()).toBeVisible();
});

test('market details fit common desktop and mobile viewports', async ({ page }) => {
	for (const width of [320, 390, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		for (const market of ['JP', 'US']) {
			await page.goto(`/markets?market=${market}`);
			await expect(page.getByRole('heading', { name: 'マーケット', exact: true })).toBeVisible();
			const sectorCharts = page
				.getByRole('region', { name: '動きが目立った業種' })
				.locator('.sector-chart canvas');
			await expect(sectorCharts.first()).toBeVisible();
			const layout = await page.evaluate(() => ({
				viewport: window.innerWidth,
				document: document.documentElement.scrollWidth,
				sectorCharts: [...document.querySelectorAll('.sector-chart')].map((chart) => {
					const parent = chart.getBoundingClientRect();
					const canvas = chart.querySelector('canvas')?.getBoundingClientRect();
					return canvas ? { parentRight: parent.right, canvasRight: canvas.right } : null;
				}),
				sections: [...document.querySelectorAll('main section')].map((section) => {
					const { left, right } = section.getBoundingClientRect();
					return { left, right };
				})
			}));
			expect(layout.document).toBeLessThanOrEqual(layout.viewport);
			for (const chart of layout.sectorCharts) {
				if (chart) expect(chart.canvasRight).toBeLessThanOrEqual(chart.parentRight + 1);
			}
			for (const section of layout.sections) {
				expect(section.left).toBeGreaterThanOrEqual(0);
				expect(section.right).toBeLessThanOrEqual(width);
			}
		}
	}
});

test('learning guide teaches each indicator and returns to the selected company', async ({
	page
}) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto('/learn?from=demo-jp-a&market=JP');
	await expect(page.getByRole('heading', { level: 1, name: '学習ガイド' })).toBeVisible();
	await expect(page.getByRole('navigation', { name: '目次' })).toBeVisible();
	await expect(page.locator('.lesson')).toHaveCount(11);
	await expect(page.locator('.lesson-group > h2', { hasText: '価格と取引量' })).toBeVisible();
	await expect(page.locator('.lesson-group > h2', { hasText: 'トレンドと勢い' })).toBeVisible();
	await expect(page.locator('.lesson-group > h2', { hasText: '値動きの幅と比較' })).toBeVisible();
	await expect(page.getByText('例題', { exact: true }).first()).toBeVisible();
	await expect(page.getByText('読み違えやすい点', { exact: true }).first()).toBeVisible();

	const smaLesson = page.locator('#sma');
	await expect(smaLesson).toContainText('SMA・EMA');
	await smaLesson.getByText('計算方法', { exact: true }).click();
	await expect(smaLesson.locator('details')).toHaveAttribute('open', '');
	await expect(smaLesson.locator('details')).toContainText('直近N取引日');

	await page.goto('/learn?from=demo-jp-a&market=JP#sma20');
	await expect(page).toHaveURL(/#sma20$/);
	await expect(page.locator('#sma')).toBeInViewport();
	await expect(page.getByRole('link', { name: '見ていた銘柄に戻る' })).toHaveAttribute(
		'href',
		/companies\/demo-jp-a\?market=JP#price-analysis$/
	);

	await page.getByRole('link', { name: '見ていた銘柄に戻る' }).click();
	await expect(page).toHaveURL(/companies\/demo-jp-a\?market=JP#price-analysis$/);
	await page.getByRole('combobox', { name: 'チャートに表示する指標' }).selectOption('rsi14');
	await page.getByRole('button', { name: 'RSI 14 の読み方' }).click();
	await page.getByRole('link', { name: /くわしい解説を見る/ }).click();
	await expect(page).toHaveURL(/learn\?from=demo-jp-a&market=JP#rsi14$/);
	await expect(page.locator('#rsi14')).toBeInViewport();
	await page.getByRole('link', { name: '見ていた銘柄に戻る' }).click();
	const metricHelp = page.getByRole('button', { name: 'SMA 20の解説' });
	await metricHelp.click();
	await page.getByRole('link', { name: /くわしい解説を見る/ }).click();
	await expect(page).toHaveURL(/learn\?from=demo-jp-a&market=JP#sma$/);
	await page.setViewportSize({ width: 360, height: 800 });
	await expect
		.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
		.toBe(true);
});
