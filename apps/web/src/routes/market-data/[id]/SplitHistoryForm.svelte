<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import { localDateTime, number, type Locale } from '$lib/ui';
	import { marketDataMessages } from '../messages';

	interface SplitHistory {
		from: string;
		to: string;
		received: number;
		observedAt: string;
	}

	let {
		instrumentId,
		firstSession,
		lastSession,
		latest,
		locale
	}: {
		instrumentId: string;
		firstSession: string;
		lastSession: string;
		latest: SplitHistory | null;
		locale: Locale;
	} = $props();
	let ready = $state(false);
	let pending = $state(false);
	let saved = $state.raw<SplitHistory | null>(null);
	let failure = $state('');
	let summary = $derived(saved ?? latest);
	let t = $derived(marketDataMessages[locale]);
	const copy = {
		en: {
			title: 'Split history',
			hint: 'Fetch split events for these dates using one EODHD request.',
			sync: 'Fetch split history',
			working: 'Fetching split history…',
			complete: 'Split observation saved.',
			failed: 'Split history could not be fetched. Check the dates and your provider plan.',
			events: 'Events returned'
		},
		ja: {
			title: '株式分割履歴',
			hint: 'EODHD へのリクエスト1回で、指定期間の分割履歴を取得します。',
			sync: '分割履歴を取得',
			working: '分割履歴を取得しています…',
			complete: '分割履歴の観測を保存しました。',
			failed: '分割履歴を取得できませんでした。指定期間と契約プランを確認してください。',
			events: '取得したイベント数'
		}
	};
	let label = $derived(copy[locale]);
	let errorLabel = $derived(
		Object.hasOwn(t.errors, failure) && failure !== 'invalid_request'
			? t.errors[failure as keyof typeof t.errors]
			: label.failed
	);

	onMount(() => {
		ready = true;
	});

	async function sync(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		if (!ready || pending) return;
		const values = new FormData(event.currentTarget);
		failure = '';
		pending = true;
		try {
			const response = await fetch(resolve('/api/v1/market-splits'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'same-origin',
				redirect: 'error',
				body: JSON.stringify({ instrumentId, from: values.get('from'), to: values.get('to') })
			});
			if (response.ok) {
				saved = (await response.json()) as SplitHistory;
			} else {
				const result = (await response.json()) as { error?: { code?: string } };
				failure = result.error?.code ?? 'split_failed';
			}
		} catch {
			failure = 'split_failed';
		} finally {
			pending = false;
		}
	}
</script>

<section class="panel split-history" aria-labelledby="split-history-label">
	<div class="panel-head"><h2 id="split-history-label">{label.title}</h2></div>
	<div class="panel-body">
		<p class="small muted">{label.hint}</p>
		<form method="post" onsubmit={sync}>
			<div class="split-dates">
				<label>{t.from}<input name="from" type="date" value={firstSession} required /></label>
				<label>{t.to}<input name="to" type="date" value={lastSession} required /></label>
			</div>
			<button class="button" disabled={!ready || pending} type="submit">{label.sync}</button>
		</form>
		<p role="status">{pending ? label.working : saved && !failure ? label.complete : ''}</p>
		{#if failure}<p role="alert" class="negative">{errorLabel}</p>{/if}
		{#if summary}
			<p class="small muted">
				{label.events}
				{number(summary.received, locale)} ·
				<time datetime={summary.from}>{summary.from}</time> –
				<time datetime={summary.to}>{summary.to}</time> ·
				<time datetime={summary.observedAt}
					>{localDateTime(summary.observedAt, 'UTC', locale)} UTC</time
				>
			</p>
		{/if}
	</div>
</section>

<style>
	.split-history {
		margin-block-start: 16px;
	}
	form {
		display: grid;
		gap: 10px;
		justify-items: start;
	}
	.split-dates {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 12px;
	}
	label {
		display: grid;
		gap: 4px;
	}
	input {
		color: var(--text);
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 6px;
		min-height: 40px;
		padding: 6px 10px;
	}
	p:empty {
		margin: 0;
	}
</style>
