<script lang="ts">
	import { resolve } from '$app/paths';
	import { marketDataMessages, providerNames } from '../messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let market = $derived(marketDataMessages[data.locale]);
	const copy = {
		en: {
			hint: 'Manual and scheduled requests share these limits. The periods reset in UTC. A limit of zero pauses requests.',
			daily: 'Daily limit',
			monthly: 'Monthly limit',
			save: 'Save limits',
			defaults: 'Using the installation defaults.',
			saved: (name: string) => `${name} limits saved.`,
			errors: {
				invalid: 'Enter nonnegative whole numbers for both limits.',
				unavailable: 'Limits could not be saved.'
			}
		},
		ja: {
			hint: '手動取得と定期取得で上限を共有します。集計期間はUTCで切り替わります。上限を0にすると取得を停止します。',
			daily: '日次上限',
			monthly: '月次上限',
			save: '上限を保存',
			defaults: '設置時の既定値を使用しています。',
			saved: (name: string) => `${name} の上限を保存しました。`,
			errors: {
				invalid: '両方の上限に0以上の整数を入力してください。',
				unavailable: '上限を保存できませんでした。'
			}
		}
	};
	let t = $derived(copy[data.locale]);
</script>

<svelte:head><title>{market.budgetSettings} · Trendivis</title></svelte:head>

<div class="page-heading research-page-header">
	<div>
		<h1>{market.budgetSettings}</h1>
		<p>{t.hint}</p>
	</div>
	<a class="button" href={resolve('/market-data')}>{market.title}</a>
</div>

{#if form?.saved}<p role="status">{t.saved(providerNames[form.saved])}</p>{/if}
{#if form?.error}<p class="negative" role="alert">{t.errors[form.error]}</p>{/if}

<div class="budget-list">
	{#each data.policies as entry (entry.provider)}
		<section class="panel" aria-labelledby={`budget-${entry.provider}`}>
			<div class="panel-head">
				<h2 id={`budget-${entry.provider}`} class="research-section-title">
					{providerNames[entry.provider]}
				</h2>
			</div>
			<form class="panel-body" method="post">
				<input type="hidden" name="provider" value={entry.provider} />
				<label
					>{t.daily}<input
						type="number"
						name="daily"
						min="0"
						step="1"
						value={entry.daily}
						required
					/></label
				>
				<label
					>{t.monthly}<input
						type="number"
						name="monthly"
						min="0"
						step="1"
						value={entry.monthly}
						required
					/></label
				>
				{#if !entry.configured}<p class="small muted">{t.defaults}</p>{/if}
				<button class="button primary" type="submit">{t.save}</button>
			</form>
		</section>
	{/each}
</div>

<style>
	.budget-list {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
		gap: 16px;
	}
	form,
	label {
		display: grid;
		gap: 8px;
	}
	input[type='number'] {
		min-height: 40px;
		color: var(--text);
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 6px;
		padding: 6px 10px;
		font: inherit;
	}
	button {
		justify-self: start;
	}
</style>
