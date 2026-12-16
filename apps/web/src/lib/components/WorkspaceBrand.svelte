<script lang="ts">
	let {
		href,
		compact = false,
		class: className = ''
	}: {
		href: string;
		compact?: boolean;
		class?: string;
	} = $props();
</script>

<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
<a class={`workspace-brand ${className}`} class:compact {href}>
	<span class="brand-mark" aria-hidden="true"><i></i></span>
	<span>Trendivis</span>
</a>

<style>
	.workspace-brand {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		width: fit-content;
		min-height: 44px;
		padding-inline: 7px;
		color: var(--text);
		font-size: clamp(23px, 2vw, 29px);
		font-weight: 780;
		letter-spacing: -0.06em;
	}
	.brand-mark {
		width: 35px;
		height: 31px;
		flex: none;
		position: relative;
	}
	.brand-mark::before,
	.brand-mark::after {
		position: absolute;
		bottom: 2px;
		content: '';
		clip-path: polygon(0 100%, 47% 10%, 54% 10%, 100% 100%);
	}
	.brand-mark::before {
		width: 24px;
		height: 26px;
		left: 0;
		background: #59bd9d;
	}
	.brand-mark::after {
		width: 26px;
		height: 25px;
		right: 0;
		background: #117260;
	}
	.brand-mark i {
		position: absolute;
		z-index: 1;
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: #ffb735;
		top: 0;
		right: 2px;
	}
	@media (max-width: 767px) {
		.workspace-brand {
			padding-inline: 0;
			font-size: 23px;
			gap: 7px;
		}
		.brand-mark {
			scale: 0.83;
			margin-right: -3px;
			transform-origin: left center;
		}
	}
	.workspace-brand.compact {
		font-size: 21px;
		gap: 5px;
		padding-inline: 0;
	}
</style>
