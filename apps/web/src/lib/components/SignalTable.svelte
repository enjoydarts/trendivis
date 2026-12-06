<script lang="ts">
	import { resolve } from '$app/paths';
	import { instrumentName } from '@trendivis/providers/names';
	import Icon from '$lib/components/Icon.svelte';
	import { families, messages, number, type Locale } from '$lib/ui';
	import type { SignalRow } from '$lib/workbench';

	let { signals, locale }: { signals: SignalRow[]; locale: Locale } = $props();
	let t = $derived(messages[locale]);
</script>

{#if signals.length}
	<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th scope="col">{t.instrument}</th>
					<th scope="col" class="extra">{t.trigger}</th>
					<th scope="col">{t.direction}</th>
					<th scope="col" class="score-col">{t.score}</th>
					<th scope="col">{t.session}</th>
				</tr>
			</thead>
			<tbody>
				{#each signals as signal (signal.id)}
					{@const evidence = signal.components.filter((item) => item.points > 0).slice(0, 2)}
					<tr>
						<td>
							<a class="instrument" href={resolve('/signals/[id]', { id: signal.id })}>
								<strong>{signal.instrument.symbol}</strong>
								<span
									>{signal.instrument.market}
									<span class="instrument-name">· {instrumentName(signal.instrument, locale)}</span
									></span
								>
							</a>
						</td>
						<td class="extra text-muted"
							>{evidence.map((item) => families[locale][item.family]).join(' · ') || '—'}</td
						>
						<td>
							<span class={['direction', signal.direction === 'bullish' ? 'positive' : 'negative']}>
								<Icon name={signal.direction === 'bullish' ? 'up' : 'down'} size={15} />{t[
									signal.direction
								]}
							</span>
						</td>
						<td class="score-col"
							><strong class="numeric">{number(signal.score, locale)}</strong></td
						>
						<td class="numeric text-muted date-col">{signal.session}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
{:else}
	<p class="empty">{t.noSignals}</p>
{/if}

<style>
	tbody tr {
		position: relative;
	}
	.instrument::after {
		content: '';
		position: absolute;
		inset: 0;
	}
	.instrument {
		display: grid;
		align-content: center;
		min-height: 44px;
	}
	.instrument strong {
		font-family: var(--mono);
		font-weight: 700;
	}
	.instrument:hover strong {
		text-decoration: underline;
		color: var(--brand);
	}
	.instrument span {
		color: var(--muted);
		font-size: 11px;
	}
	.text-muted {
		color: var(--muted);
		font-size: 12px;
	}
	.score-col {
		text-align: right;
	}
	.date-col {
		white-space: nowrap;
	}
	@media (max-width: 767px) {
		.extra,
		.instrument-name {
			display: none;
		}
		.date-col {
			font-size: 11px;
		}
		.direction {
			font-size: 12px;
			gap: 1px;
		}
	}
</style>
