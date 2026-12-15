<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		id,
		label,
		iconOnly = false,
		children
	}: { id: string; label: string; iconOnly?: boolean; children: Snippet } = $props();
</script>

<div class="chart-guide">
	<button
		class="guide-trigger"
		class:icon-only={iconOnly}
		type="button"
		style="anchor-name: --{id}"
		popovertarget={id}
		popovertargetaction="toggle"
		aria-haspopup="dialog"
		aria-label={label}
	>
		<span class="help-icon" aria-hidden="true">?</span>
		{#if !iconOnly}<span>{label}</span>{/if}
	</button>
	<div
		{id}
		class="guide-popover"
		popover="auto"
		style="position-anchor: --{id}"
		role="dialog"
		aria-label={label}
	>
		<div class="popover-heading">
			<strong>{label}</strong>
			<button
				class="popover-close"
				type="button"
				popovertarget={id}
				popovertargetaction="hide"
				aria-label="ガイドを閉じる">×</button
			>
		</div>
		<div class="popover-content">
			{@render children()}
		</div>
	</div>
</div>

<style>
	.chart-guide {
		display: inline-flex;
		max-width: 100%;
		vertical-align: middle;
	}

	.guide-trigger {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		max-width: 100%;
		padding: 0.4rem 0.55rem 0.4rem 0;
		border: 0;
		color: var(--brand);
		background: transparent;
		font: inherit;
		text-align: start;
		cursor: pointer;
	}

	.guide-trigger:hover > span:last-child {
		text-decoration: underline;
		text-underline-offset: 0.15em;
	}

	.guide-trigger.icon-only {
		width: 28px;
		height: 28px;
		justify-content: center;
		padding: 0;
	}

	.icon-only:hover .help-icon {
		background: var(--brand-soft);
		text-decoration: none;
	}

	.guide-trigger:focus-visible,
	.popover-close:focus-visible {
		outline: 2px solid var(--brand);
		outline-offset: 3px;
		border-radius: 0.4rem;
	}

	.help-icon {
		display: grid;
		flex: 0 0 1.35rem;
		width: 1.35rem;
		height: 1.35rem;
		place-items: center;
		border: 1px solid currentColor;
		border-radius: 50%;
		font-size: 0.8rem;
		font-weight: 700;
	}

	.guide-popover {
		position: fixed;
		inset: auto;
		position-area: bottom span-right;
		position-try-fallbacks:
			flip-block,
			flip-inline,
			flip-block flip-inline;
		margin: 0.4rem 0 0;
		width: max-content;
		max-width: min(27rem, calc(100vw - 2rem));
		max-height: min(70vh, 28rem);
		overflow: auto;
		padding: 0.85rem 1rem;
		border: 1px solid var(--border);
		border-radius: 0.85rem;
		color: var(--text);
		background: var(--surface);
		box-shadow: 0 12px 32px #102a3040;
	}

	.guide-popover:popover-open {
		display: grid;
		gap: 0.65rem;
	}

	.popover-heading {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		color: var(--text);
	}

	.popover-close {
		display: grid;
		flex: 0 0 1.75rem;
		width: 1.75rem;
		height: 1.75rem;
		place-items: center;
		padding: 0;
		border: 1px solid var(--border);
		border-radius: 0.5rem;
		color: var(--muted);
		background: var(--surface);
		font-size: 1.2rem;
		line-height: 1;
		cursor: pointer;
	}

	.popover-content {
		display: grid;
		gap: 0.55rem;
		min-width: 0;
		line-height: 1.55;
	}

	.popover-content :global(p) {
		margin: 0;
		color: var(--muted);
	}

	.popover-content :global(b) {
		color: var(--text);
	}

	.popover-content :global(a) {
		width: fit-content;
		color: var(--brand);
	}
</style>
