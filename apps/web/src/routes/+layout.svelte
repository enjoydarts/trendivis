<script lang="ts">
	import { page } from '$app/state';
	import { asset, resolve } from '$app/paths';
	import { afterNavigate } from '$app/navigation';
	import Icon from '$lib/components/Icon.svelte';
	import ResearchShell from '$lib/insights/ResearchShell.svelte';
	import { researchSection } from '$lib/insights/navigation.ts';
	import { messages } from '$lib/ui';
	import '$lib/tokens.css';
	import '$lib/workspace.css';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();
	let menu = $state<HTMLDialogElement>();
	let t = $derived(messages[data.locale]);
	let returnTo = $derived(page.url.pathname + page.url.search);
	type Section = 'signals' | 'analysis' | 'marketData' | 'connections' | 'passkeys';
	const sections = new Map<string, Section>([
		['signals', 'signals'],
		['analysis', 'analysis'],
		['market-data', 'marketData'],
		['connections', 'connections'],
		['passkeys', 'passkeys']
	]);
	let route: Section | 'overview' = $derived(
		sections.get(page.url.pathname.split('/')[1]) ?? 'overview'
	);
	let currentResearch = $derived(data.insightsEnabled ? researchSection(page.route.id) : null);
	const descriptions = {
		ja: {
			research: '日本株・米国株の動きを調べる Trendivis',
			workspace: '売買シグナルを検証する Trendivis の調査画面'
		},
		en: {
			research: 'Trendivis JP and US stock research',
			workspace: 'Trendivis technical signal research workspace'
		}
	};
	let nextTheme: 'light' | 'dark' = $derived(
		(currentResearch ? data.researchTheme : data.theme) === 'dark' ? 'light' : 'dark'
	);

	afterNavigate(() => menu?.close());
	$effect(() => {
		document.documentElement.lang = data.locale;
		document.documentElement.dataset.theme = data.theme;
	});
</script>

<svelte:head>
	<meta
		name="description"
		content={descriptions[data.locale][data.insightsEnabled ? 'research' : 'workspace']}
	/>
</svelte:head>

{#snippet navigation()}
	<nav class="main-nav" aria-label={t.navigation}>
		<a href={resolve('/')} aria-current={route === 'overview' ? 'page' : undefined}
			><Icon name="grid" /> {t.overview}</a
		>
		<a href={resolve('/signals')} aria-current={route === 'signals' ? 'page' : undefined}
			><Icon name="pulse" /> {t.signals}</a
		>
		<a href={resolve('/analysis')} aria-current={route === 'analysis' ? 'page' : undefined}
			><Icon name="lab" /> {t.analysis}</a
		>
		{#if data.signedIn}
			<a href={resolve('/market-data')} aria-current={route === 'marketData' ? 'page' : undefined}
				><Icon name="calendar" /> {t.marketData}</a
			>
		{/if}
		<a href={resolve('/connections')} aria-current={route === 'connections' ? 'page' : undefined}
			><Icon name="plug" /> {t.connections}</a
		>
		{#if data.passkeyEnabled}
			<a href={resolve('/passkeys')} aria-current={route === 'passkeys' ? 'page' : undefined}
				><Icon name="lock" /> {t.passkeys}</a
			>
		{/if}
	</nav>
{/snippet}

{#snippet preferences()}
	<div class="preferences">
		<div class="preference">
			<span>{t.language}</span>
			<form action={resolve('/preferences')} method="POST" class="segment languages">
				<input type="hidden" name="returnTo" value={returnTo} />
				<button name="locale" value="en" aria-label="English" aria-pressed={data.locale === 'en'}
					>EN</button
				>
				<button name="locale" value="ja" aria-label="日本語" aria-pressed={data.locale === 'ja'}
					>JA</button
				>
			</form>
		</div>
		<div class="preference">
			<span>{t.theme}</span>
			<form action={resolve('/preferences')} method="POST">
				<input type="hidden" name="returnTo" value={returnTo} />
				<button
					class="icon-button"
					name="theme"
					value={nextTheme}
					aria-label={t[nextTheme]}
					title={t[nextTheme]}
				>
					<Icon name={nextTheme === 'light' ? 'sun' : 'moon'} size={17} />
				</button>
			</form>
		</div>
	</div>
{/snippet}

<a class="skip-link" href="#main">{t.skip}</a>

{#if data.passkeyEnabled && !data.signedIn}
	<div class="sign-in-shell">
		<header class="sign-in-header">
			<div class="sign-in-header-inner">
				<a class="brand" href={resolve('/login')}>
					<img
						src={asset(data.theme === 'dark' ? '/logo-dark.svg' : '/logo-light.svg')}
						alt="Trendivis"
					/>
				</a>
				{@render preferences()}
			</div>
		</header>
		<main id="main" class="sign-in-main" tabindex="-1">{@render children()}</main>
	</div>
{:else if currentResearch}
	<ResearchShell
		section={currentResearch}
		theme={data.researchTheme}
		locale={data.locale}
		mode={data.researchMode}
		fx={data.researchFx}
		signedIn={data.signedIn}
		passkeyEnabled={data.passkeyEnabled}
		workbenchEnabled={data.workbenchEnabled}
		renewalEnabled={data.renewalEnabled}
		{children}
		{preferences}
	/>
{:else}
	<div class="shell">
		<aside class="sidebar">
			<a class="brand" href={resolve('/')}
				><img
					src={asset(data.theme === 'dark' ? '/logo-dark.svg' : '/logo-light.svg')}
					alt="Trendivis"
				/></a
			>
			<div class="nav-body">{@render navigation()}</div>
			{@render preferences()}
		</aside>

		<div class="workspace">
			<header class="topbar">
				<div class="top-context">
					<button
						class="icon-button menu-trigger"
						aria-label={t.openMenu}
						disabled={!menu}
						onclick={() => menu?.showModal()}><Icon name="menu" /></button
					>
					<a class="mobile-brand" href={resolve('/')}
						><img
							src={asset(data.theme === 'dark' ? '/logo-dark.svg' : '/logo-light.svg')}
							alt="Trendivis"
						/></a
					>
					<span class="desktop-context">{t.workspace}</span>
					<span class="context-slash" aria-hidden="true">/</span>
					<span class="desktop-context current-context">{t[route]}</span>
				</div>
				{#if route !== 'marketData'}
					<span class="fixture-label"><Icon name="lab" size={15} /> <span>{t.synthetic}</span></span
					>
				{/if}
			</header>

			<main id="main" class="main-content" tabindex="-1">
				{@render children()}
			</main>
		</div>
	</div>

	<dialog class="drawer" bind:this={menu} aria-label={t.navigation}>
		<div class="drawer-header">
			<a class="brand" href={resolve('/')}
				><img
					src={asset(data.theme === 'dark' ? '/logo-dark.svg' : '/logo-light.svg')}
					alt="Trendivis"
				/></a
			>
			<form method="dialog">
				<button class="icon-button" aria-label={t.closeMenu}><Icon name="close" /></button>
			</form>
		</div>
		<div class="nav-body">{@render navigation()}</div>
		{@render preferences()}
	</dialog>
{/if}

<style>
	.sign-in-shell {
		display: grid;
		grid-template-rows: auto 1fr;
		min-height: 100dvh;
	}
	.sign-in-header {
		background: var(--surface);
		border-bottom: 1px solid var(--border);
	}
	.sign-in-header-inner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 72px;
		max-width: 1200px;
		margin-inline: auto;
		padding-inline: clamp(16px, 4vw, 36px);
	}
	.sign-in-header .brand {
		min-width: 0;
	}
	.sign-in-header .brand img {
		width: 164px;
	}
	.sign-in-header :global(.preferences) {
		display: flex;
		flex: none;
		gap: 8px;
		border: 0;
		padding: 0;
	}
	.sign-in-header :global(.preference > span) {
		display: none;
	}
	.sign-in-main {
		display: grid;
		place-items: center;
		min-width: 0;
		padding: clamp(24px, 6vh, 72px) clamp(16px, 4vw, 36px);
	}
	@media (max-width: 540px) {
		.sign-in-header-inner {
			min-height: 64px;
		}
		.sign-in-header .brand img {
			width: 142px;
		}
	}
	@media (max-width: 540px) and (max-height: 700px) {
		.sign-in-main {
			padding-block: 24px;
		}
	}
</style>
