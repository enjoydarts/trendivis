<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import Icon from '$lib/components/Icon.svelte';
	import WorkspaceBrand from '$lib/components/WorkspaceBrand.svelte';
	import type { Snippet } from 'svelte';
	import { isResearchTool, type ResearchSection } from './navigation.ts';
	import './research.css';

	let {
		section,
		theme,
		locale,
		mode,
		fx,
		signedIn,
		passkeyEnabled,
		workbenchEnabled,
		renewalEnabled = false,
		children,
		preferences
	}: {
		section: ResearchSection;
		theme: 'light' | 'dark';
		locale: 'ja' | 'en';
		mode: 'demo' | 'private' | null;
		fx:
			| { kind: 'daily'; rate: number; date: string }
			| { kind: 'quote'; rate: number; quoteTimestamp: number; stale: boolean }
			| null;
		signedIn: boolean;
		passkeyEnabled: boolean;
		workbenchEnabled: boolean;
		renewalEnabled?: boolean;
		children: Snippet;
		preferences: Snippet;
	} = $props();

	let more = $state<HTMLDialogElement>();
	let search = $state<HTMLDialogElement>();
	let mobileInput = $state<HTMLInputElement>();
	let desktopInput = $state<HTMLInputElement>();
	const active = $derived(section === 'companies' ? 'discover' : section);
	const toolsPage = $derived(isResearchTool(section));
	const fxTime = new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'Asia/Tokyo',
		month: 'numeric',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	});
	const modeLabel = $derived.by(() => {
		if (section === 'connections' || section === 'passkeys' || section === 'market-data')
			return null;
		if (toolsPage || mode === null) return null;
		return mode === 'private' ? '非公開実データ' : '架空データ';
	});
	const items = [
		{ path: '/today', section: 'today', label: '今日', icon: 'grid' },
		{ path: '/saved', section: 'saved', label: '気になる', icon: 'bookmark' },
		{ path: '/discover', section: 'discover', label: '探す', icon: 'compass' },
		{ path: '/review', section: 'review', label: '振り返り', icon: 'clock' }
	] as const;
	const analysisItems = [
		{ path: '/analysis', section: 'analysis', label: '分析ツール', icon: 'trend' },
		{ path: '/signals', section: 'signals', label: 'シグナル', icon: 'pulse' }
	] as const;
	const aiItems = [
		{ path: '/analyses', section: 'analyses', label: 'AI分析履歴', icon: 'lab' },
		{ path: '/ai-settings', section: 'ai-settings', label: 'AI設定', icon: 'settings' },
		{ path: '/ai-costs', section: 'ai-costs', label: 'AI費用', icon: 'bars' }
	] as const;
	const studyItems = [
		{ path: '/markets', section: 'markets', label: 'マーケット', icon: 'bars' },
		{ path: '/compare', section: 'compare', label: '銘柄比較', icon: 'trend' },
		{ path: '/learn', section: 'learn', label: '学習', icon: 'compass' }
	] as const;

	afterNavigate(() => {
		more?.close();
		search?.close();
	});

	function focusSearch() {
		if (desktopInput?.getClientRects().length) desktopInput.focus();
		else if (search && !search.open) {
			search.showModal();
			mobileInput?.focus();
		}
	}

	function searchShortcut(event: KeyboardEvent) {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			focusSearch();
		}
	}
</script>

<svelte:window onkeydown={searchShortcut} />

{#snippet primaryNavigation()}
	{#each items.filter((item) => renewalEnabled || item.section !== 'review') as item (item.section)}
		<a
			href={resolve(item.path)}
			aria-current={active === item.section
				? section === 'companies'
					? 'location'
					: 'page'
				: undefined}
		>
			<Icon name={item.icon} size={21} />
			{item.section === 'today' && !renewalEnabled ? '概況' : item.label}
		</a>
	{/each}
{/snippet}

{#snippet analysisLinks()}
	{#each analysisItems as item (item.section)}
		<a
			href={resolve(item.path)}
			aria-current={section === item.section
				? page.route.id === item.path
					? 'page'
					: 'location'
				: undefined}><Icon name={item.icon} size={20} /> {item.label}</a
		>
	{/each}
{/snippet}

{#snippet studyLinks()}
	{#each studyItems as item (item.section)}
		<a href={resolve(item.path)} aria-current={section === item.section ? 'page' : undefined}>
			<Icon name={item.icon} size={20} />
			{item.label}
		</a>
	{/each}
{/snippet}

{#snippet aiLinks()}
	{#each aiItems as item (item.section)}
		<a href={resolve(item.path)} aria-current={section === item.section ? 'page' : undefined}>
			<Icon name={item.icon} size={20} />
			{item.label}
		</a>
	{/each}
{/snippet}

{#snippet marketDataLink()}
	<a
		href={resolve(renewalEnabled || workbenchEnabled ? '/market-data' : '/market-data?source=csv')}
		aria-current={section === 'market-data'
			? page.route.id === '/market-data'
				? 'page'
				: 'location'
			: undefined}><Icon name="database" size={20} /> データ管理</a
	>
{/snippet}

<div class="research-root research-shell" data-research-theme={theme} lang="ja">
	<aside class="research-sidebar">
		<WorkspaceBrand href={resolve('/today')} />
		<nav class="research-side-nav" aria-label="株式リサーチ">
			{@render primaryNavigation()}
			{@render studyLinks()}
			{#if mode === 'demo' && workbenchEnabled}
				<div class="analysis-navigation">
					<p>詳細分析</p>
					{@render analysisLinks()}
				</div>
			{/if}
			{#if mode === 'private' && signedIn}
				<div class="analysis-navigation">
					<p>AI分析</p>
					{@render aiLinks()}
				</div>
			{/if}
		</nav>
		<div class="research-side-tools">
			{#if signedIn}{@render marketDataLink()}{/if}
			<button
				type="button"
				aria-haspopup="dialog"
				aria-current={section === 'overview' || section === 'connections' || section === 'passkeys'
					? 'location'
					: undefined}
				onclick={() => more?.showModal()}><Icon name="settings" size={20} /> 設定・その他</button
			>
		</div>
	</aside>

	<div class="research-workspace">
		<header class="research-topbar workspace-topbar">
			<div class="research-topbar-inner workspace-topbar-inner">
				<div class="research-mobile-brand"><WorkspaceBrand href={resolve('/today')} /></div>
				<form class="global-search" action={resolve('/discover')} method="GET" role="search">
					<input type="hidden" name="market" value="ALL" />
					<button type="submit" aria-label="銘柄を検索"><Icon name="search" size={21} /></button>
					<input
						bind:this={desktopInput}
						type="search"
						name="q"
						aria-label="日米の会社名・コード・ティッカーで検索"
						placeholder="日米の会社名・コード・ティッカー"
						value={page.url.searchParams.get('q') ?? ''}
						maxlength="200"
					/>
					<kbd aria-label="Command または Control と K">⌘ K</kbd>
				</form>
				<div class="research-header-tools">
					{#if fx}
						<span class="header-fx" class:fx-quote={fx.kind === 'quote'}>
							<span>
								USD/JPY <strong
									>{fx.rate.toLocaleString('ja-JP', {
										minimumFractionDigits: 2,
										maximumFractionDigits: 4
									})}</strong
								>
							</span>
							{#if fx.kind === 'quote'}
								<small>
									{fx.stale ? '最終値' : '遅延'}
									<time datetime={new Date(fx.quoteTimestamp).toISOString()}>
										{fxTime.format(fx.quoteTimestamp)} JST
									</time>
								</small>
							{:else}
								<small>日次終値 <time datetime={fx.date}>{fx.date}</time></small>
							{/if}
						</span>
					{/if}
					{#if modeLabel}<span class="research-mode">{modeLabel}</span>{/if}
				</div>
				<button type="button" class="mobile-search" aria-label="銘柄を検索" onclick={focusSearch}>
					<Icon name="search" size={23} />
				</button>
			</div>
		</header>

		<main id="main" class="research-main workspace-content" tabindex="-1">
			{#if toolsPage}
				<div class="research-tools" lang={locale}>{@render children()}</div>
			{:else}
				{@render children()}
			{/if}
			{#if page.data.logoDevPublishableKey}
				<footer class="logo-attribution" lang={locale}>
					<a href="https://logo.dev" target="_blank" rel="noreferrer noopener"
						>{locale === 'ja' ? 'ロゴ提供：Logo.dev' : 'Logos provided by Logo.dev'}</a
					>
				</footer>
			{/if}
		</main>
	</div>

	<nav class="research-bottom-nav" class:renewed={renewalEnabled} aria-label="株式リサーチ">
		{@render primaryNavigation()}
		<button
			type="button"
			aria-haspopup="dialog"
			aria-current={toolsPage ? 'location' : undefined}
			onclick={() => more?.showModal()}
		>
			<Icon name="more" size={21} /> その他
		</button>
	</nav>
</div>

<dialog
	class="research-root research-dialog"
	data-research-theme={theme}
	bind:this={more}
	aria-label="設定・その他"
	lang="ja"
>
	<div class="dialog-heading">
		<h2>設定・その他</h2>
		<form method="dialog">
			<button type="submit" aria-label="閉じる"><Icon name="close" /></button>
		</form>
	</div>
	<nav class="dialog-links" aria-label="ツール">
		{@render studyLinks()}
		{#if mode === 'demo' && workbenchEnabled}{@render analysisLinks()}{/if}
		{#if mode === 'private' && signedIn}{@render aiLinks()}{/if}
		{#if signedIn}{@render marketDataLink()}{/if}
		{#if signedIn || workbenchEnabled}
			<a
				href={resolve('/connections')}
				aria-current={section === 'connections' ? 'page' : undefined}
				><Icon name="plug" size={20} /> データ接続</a
			>
			{#if passkeyEnabled}
				<a href={resolve('/passkeys')} aria-current={section === 'passkeys' ? 'page' : undefined}
					><Icon name="lock" size={20} /> パスキー</a
				>
			{/if}
		{/if}
		{#if mode === 'demo'}
			<a href={resolve('/?legacy=1')} aria-current={section === 'overview' ? 'page' : undefined}
				><Icon name="grid" size={20} /> 従来のダッシュボード</a
			>
		{/if}
	</nav>
	{@render preferences()}
</dialog>

<dialog
	class="research-root research-dialog search-dialog"
	data-research-theme={theme}
	bind:this={search}
	aria-label="銘柄を検索"
	lang="ja"
>
	<div class="dialog-heading">
		<h2>銘柄を検索</h2>
		<form method="dialog">
			<button type="submit" aria-label="閉じる"><Icon name="close" /></button>
		</form>
	</div>
	<form class="dialog-search" action={resolve('/discover')} method="GET" role="search">
		<input type="hidden" name="market" value="ALL" />
		<label for="mobile-security-search">日米の会社名・コード・ティッカー</label>
		<input
			id="mobile-security-search"
			bind:this={mobileInput}
			type="search"
			name="q"
			required
			maxlength="200"
			value={page.url.searchParams.get('q') ?? ''}
		/>
		<button type="submit" class="button primary">検索</button>
	</form>
</dialog>

<style>
	.logo-attribution {
		margin-top: 28px;
		padding: 12px 0 4px;
		border-top: 1px solid var(--border);
		text-align: right;
		font-size: 11px;
	}
	.logo-attribution a {
		color: var(--muted);
	}
	.logo-attribution a:hover {
		color: var(--brand);
	}
	.research-shell {
		display: grid;
		grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
		min-height: 100dvh;
	}
	.research-sidebar {
		position: sticky;
		top: 0;
		height: 100dvh;
		display: flex;
		flex-direction: column;
		overflow-y: auto;
		padding: 20px 16px;
		border-right: 1px solid var(--border);
		background: var(--surface);
	}
	.research-side-nav {
		display: grid;
		gap: 7px;
		margin-top: 32px;
	}
	.research-side-nav a,
	.research-side-tools :is(a, button),
	.dialog-links a {
		display: flex;
		gap: 11px;
		align-items: center;
		padding: 8px 11px;
		min-height: 46px;
		border-radius: var(--control-radius);
		color: var(--muted);
		font-weight: 640;
	}
	.research-side-nav a:hover,
	.research-side-tools :is(a, button):hover,
	.dialog-links a:hover {
		background: var(--panel-raised);
		color: var(--text);
	}
	.research-side-nav a[aria-current],
	.research-side-tools [aria-current],
	.dialog-links a[aria-current] {
		color: var(--selected-text);
		background: var(--brand-soft);
		font-weight: 760;
	}
	.analysis-navigation {
		margin-top: 16px;
		padding-top: 15px;
		border-top: 1px solid var(--border);
	}
	.analysis-navigation p {
		padding: 0 11px 6px;
		color: var(--muted);
		font-size: 12px;
	}
	.research-side-tools {
		display: grid;
		gap: 4px;
		margin-top: auto;
		padding-top: 18px;
	}
	.research-side-tools button,
	.research-bottom-nav button,
	.mobile-search,
	.global-search button,
	.dialog-heading button {
		border: 0;
		background: transparent;
	}
	.research-workspace {
		min-width: 0;
	}
	.research-topbar-inner {
		gap: 24px;
	}
	.global-search {
		display: flex;
		align-items: center;
		flex: 0 1 410px;
		gap: 5px;
		min-width: 0;
		padding-inline: 4px 11px;
		border: 1px solid var(--border);
		background: var(--surface);
		border-radius: var(--control-radius);
	}
	.global-search:focus-within {
		outline: 2px solid var(--brand);
		outline-offset: 2px;
	}
	.global-search button {
		display: grid;
		place-items: center;
		width: 40px;
		height: 43px;
		color: var(--muted);
	}
	.global-search input {
		flex: 1;
		min-width: 0;
		width: 100%;
		min-height: 42px;
		background: transparent;
		border: 0;
		outline: 0;
	}
	.global-search input::placeholder {
		color: var(--muted);
		opacity: 1;
	}
	kbd {
		flex: none;
		color: var(--muted);
		font: inherit;
		font-size: 12px;
		border: 1px solid var(--border);
		padding: 2px 6px;
		border-radius: 5px;
	}
	.research-header-tools {
		display: flex;
		align-items: center;
		gap: 12px;
		white-space: nowrap;
	}
	.header-fx {
		display: grid;
		gap: 0;
		color: var(--muted);
		font-size: 13px;
	}
	.header-fx small {
		font-size: 10px;
	}
	.header-fx:has(+ .research-mode) {
		padding-right: 14px;
		border-right: 1px solid var(--border);
	}
	.header-fx strong {
		font-size: 17px;
		color: var(--text);
	}
	.research-mode {
		padding: 4px 9px;
		border-radius: 7px;
		background: var(--research-tabs);
		color: var(--muted);
		font-size: 12px;
		font-weight: 700;
	}
	.research-mobile-brand,
	.mobile-search,
	.research-bottom-nav {
		display: none;
	}
	.research-dialog {
		position: fixed;
		inset: 0;
		margin: auto;
		padding: 22px;
		width: min(420px, calc(100% - 30px));
		max-height: calc(100dvh - 32px);
		border-radius: var(--radius);
		border: 1px solid var(--border);
		background: var(--surface);
		box-shadow: 0 14px 60px rgb(15 39 37 / 18%);
	}
	.research-dialog::backdrop {
		background: rgb(12 31 31 / 47%);
	}
	.dialog-heading {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 14px;
		padding-bottom: 12px;
	}
	.dialog-heading h2 {
		font-size: 20px;
	}
	.dialog-heading button {
		color: var(--muted);
		inline-size: 44px;
		block-size: 44px;
		display: grid;
		place-items: center;
	}
	.dialog-links {
		display: grid;
		gap: 3px;
		margin-bottom: 10px;
	}
	.dialog-search {
		display: grid;
		gap: 10px;
	}
	.dialog-search input {
		min-height: 46px;
		min-width: 0;
		width: 100%;
		border: 1px solid var(--border);
		border-radius: 10px;
		padding-inline: 12px;
		background: var(--bg);
	}
	@media (max-width: 767px) {
		.research-shell {
			display: block;
		}
		.research-sidebar,
		.global-search,
		.header-fx {
			display: none;
		}
		.header-fx.fx-quote {
			display: grid;
			font-size: 11px;
			padding-right: 0;
			border-right: 0;
		}
		.header-fx strong {
			font-size: 14px;
		}
		.research-header-tools:has(.fx-quote) .research-mode {
			display: none;
		}
		.research-topbar {
			position: sticky;
			z-index: 4;
			top: 0;
		}
		.research-topbar-inner {
			justify-content: flex-start;
			gap: 7px;
		}
		.research-mobile-brand {
			display: block;
		}
		.research-mode {
			font-size: 11px;
			padding-inline: 6px;
		}
		.mobile-search {
			display: grid;
			place-items: center;
			flex: none;
			width: 44px;
			height: 44px;
			margin-left: auto;
			border-radius: 10px;
			color: var(--text);
		}
		.mobile-search:hover {
			background: var(--panel-raised);
		}
		.research-main {
			padding-bottom: calc(78px + env(safe-area-inset-bottom));
			--anchor-offset: calc(var(--workspace-bar-height) + 12px);
		}
		.research-bottom-nav {
			z-index: 5;
			position: fixed;
			inset: auto 0 0;
			display: grid;
			grid-template-columns: repeat(4, minmax(0, 1fr));
			padding: 2px 7px env(safe-area-inset-bottom);
			border-top: 1px solid var(--border);
			background: var(--surface);
		}
		.research-bottom-nav.renewed {
			grid-template-columns: repeat(5, minmax(0, 1fr));
		}
		.research-bottom-nav :is(a, button) {
			min-height: 56px;
			display: grid;
			place-content: center;
			justify-items: center;
			gap: 4px;
			color: var(--muted);
			font-size: 11px;
			font-weight: 660;
		}
		.research-bottom-nav [aria-current] {
			color: var(--brand);
			font-weight: 760;
		}
	}
	@media (prefers-reduced-motion: no-preference) {
		.research-side-nav a,
		.research-side-tools :is(a, button),
		.mobile-search {
			transition:
				color 150ms ease,
				background-color 150ms ease;
		}
	}
</style>
