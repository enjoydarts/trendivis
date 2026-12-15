<script lang="ts">
	import Icon from '$lib/components/Icon.svelte';
	import { goalNames, goalQuestions, type InsightsGoal } from './types.ts';

	type Props = { selected?: InsightsGoal[]; unavailable?: InsightsGoal[] };
	let { selected = [], unavailable = [] }: Props = $props();
	const goals = Object.keys(goalNames) as InsightsGoal[];
	const visibleGoals = $derived(
		goals.filter((goal) => !unavailable.includes(goal) || selected.includes(goal))
	);
	const icons = {
		B: 'wallet',
		D: 'coins',
		G: 'sprout',
		F: 'shield',
		V: 'bars',
		T: 'trend'
	} as const;
</script>

<fieldset>
	<legend>どんな会社を探しますか？</legend>
	<div class="goals">
		{#each visibleGoals as goal (goal)}
			<label>
				<input type="checkbox" name="goals" value={goal} checked={selected.includes(goal)} />
				<span class="letter" data-goal={goal} aria-hidden="true"
					><Icon name={icons[goal]} size={19} /></span
				>
				<span class="copy"
					><strong>{goalNames[goal]}</strong><small>{goalQuestions[goal]}</small></span
				>
				<span class="checkmark" aria-hidden="true">✓</span>
			</label>
		{/each}
	</div>
</fieldset>

<style>
	fieldset {
		border: 0;
		padding: 0;
		margin: 0;
	}
	legend {
		margin-bottom: 10px;
		font-size: 14px;
		font-weight: 650;
	}
	.goals {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 10px;
	}
	label {
		display: flex;
		align-items: flex-start;
		gap: 11px;
		min-width: 0;
		min-height: 76px;
		padding: 13px 14px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--surface);
		cursor: pointer;
		transition:
			border-color 120ms ease,
			background-color 120ms ease,
			transform 120ms ease;
	}
	label:hover {
		border-color: var(--brand);
		transform: translateY(-1px);
	}
	label:has(input:checked) {
		border-color: var(--brand);
		background: var(--brand-soft);
	}
	input {
		position: absolute;
		width: 1px;
		height: 1px;
		left: -9999px;
	}
	.letter {
		display: grid;
		place-items: center;
		width: 34px;
		aspect-ratio: 1;
		border-radius: 10px;
		color: var(--brand);
		background: var(--panel-raised);
		font: 600 12px var(--mono);
		flex: none;
	}
	.copy {
		display: grid;
		gap: 4px;
		padding-top: 1px;
	}
	.copy strong {
		font-size: 12px;
	}
	.copy small {
		color: var(--muted);
		font-size: 10px;
		line-height: 1.4;
	}
	.checkmark {
		margin-left: auto;
		color: transparent;
		font-size: 13px;
		font-weight: 700;
	}
	label:has(input:checked) .checkmark {
		color: var(--brand);
	}
	label:has(input:focus-visible) {
		outline: 2px solid var(--brand);
		outline-offset: 3px;
	}
	.letter[data-goal='B'] {
		background: var(--warn-soft);
		color: var(--warning);
	}
	.letter[data-goal='D'],
	.letter[data-goal='G'] {
		background: var(--brand-soft);
	}
	.letter[data-goal='F'] {
		background: var(--research-us);
		color: var(--text);
	}
	.letter[data-goal='T'] {
		background: var(--research-inverse-soft);
		color: var(--negative);
	}
	@media (min-width: 1200px) {
		.goals {
			grid-template-columns: repeat(6, minmax(0, 1fr));
		}
		label {
			gap: 7px;
			padding-inline: 9px;
		}
	}
	@media (max-width: 900px) {
		.goals {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 500px) {
		.goals {
			gap: 7px;
		}
		label {
			min-height: 70px;
			padding: 10px;
			gap: 8px;
		}
		.copy small {
			display: none;
		}
	}
</style>
