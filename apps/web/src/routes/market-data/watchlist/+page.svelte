<script lang="ts">
	import { resolve } from '$app/paths';
	import { messages, number } from '$lib/ui';
	import { marketDataMessages, providerNames } from '../messages';
	import { watchlistAnalysisMessages } from './analysis/messages';
	import type { PageProps } from './$types';

	const copy = {
		en: {
			title: 'Watchlist',
			description: 'Manage the symbols you follow.',
			add: 'Add symbols',
			symbols: 'Symbols',
			help: 'Enter symbols from one market, separated by commas or line breaks. Examples include 7203 for Japan and AAPL.US, SPY.US, or SOX.INDX for the U.S.',
			entries: 'Watched symbols',
			scans: 'Daily scans',
			noScans: 'Daily scans will appear here after the scheduled worker runs.',
			session: 'Trading date',
			modes: { fixture: 'Synthetic', live: 'Provider data' },
			scanStatus: {
				queued: 'Queued',
				active: 'Running',
				retry: 'Retry scheduled',
				complete: 'Complete',
				partial: 'Partial',
				failed: 'Failed'
			},
			empty: 'Add your first symbols to get started.',
			status: 'Status',
			actions: 'Actions',
			enabled: 'Active',
			paused: 'Paused',
			pause: 'Pause',
			resume: 'Resume',
			remove: 'Remove',
			added: (count: number, formatted: string) =>
				count === 1 ? 'Added 1 symbol.' : `Added ${formatted} symbols.`,
			unchanged: 'These symbols are already on the watchlist.',
			updated: { pause: 'Symbol paused.', resume: 'Symbol resumed.', remove: 'Symbol removed.' },
			errors: {
				invalid_symbols: 'Enter valid symbols for the selected market.',
				invalid_action: 'The requested action is invalid.',
				missing: 'This symbol is no longer on the watchlist.',
				unavailable: 'Watchlist storage is unavailable. Try again later.'
			}
		},
		ja: {
			title: 'ウォッチリスト',
			description: '監視する銘柄を登録・管理します。',
			add: '銘柄を追加',
			symbols: '銘柄コード',
			help: '同じ市場の銘柄コードをカンマまたは改行で区切って入力します。日本の例は 7203、米国の例は AAPL.US、SPY.US、SOX.INDX です。',
			entries: '登録銘柄',
			scans: '日次スキャン',
			noScans: 'スケジュール実行後に履歴が表示されます。',
			session: '取引日',
			modes: { fixture: '架空データ', live: 'プロバイダーデータ' },
			scanStatus: {
				queued: '待機中',
				active: '実行中',
				retry: '再試行待ち',
				complete: '完了',
				partial: '一部完了',
				failed: '失敗'
			},
			empty: '最初の銘柄を追加してください。',
			status: '状態',
			actions: '操作',
			enabled: '有効',
			paused: '一時停止中',
			pause: '一時停止',
			resume: '再開',
			remove: '削除',
			added: (_count: number, formatted: string) => `${formatted} 件の銘柄を追加しました。`,
			unchanged: '指定した銘柄は登録済みです。',
			updated: {
				pause: '銘柄を一時停止しました。',
				resume: '銘柄を再開しました。',
				remove: '銘柄を削除しました。'
			},
			errors: {
				invalid_symbols: '選択した市場の有効な銘柄コードを入力してください。',
				invalid_action: '無効な操作です。',
				missing: 'この銘柄はウォッチリストに登録されていません。',
				unavailable: 'ウォッチリストを利用できません。時間をおいて再試行してください。'
			}
		}
	};
	let { data, form }: PageProps = $props();
	let t = $derived(copy[data.locale]);
	let ui = $derived(messages[data.locale]);
	let market = $derived(marketDataMessages[data.locale]);
	let feedback = $derived.by(() => {
		if (form?.added !== undefined) {
			return form.added ? t.added(form.added, number(form.added, data.locale)) : t.unchanged;
		}
		return form?.operation ? t.updated[form.operation] : '';
	});
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
	<div class="watchlist-links">
		<a class="button" href={resolve('/market-data/watchlist/analysis')}>
			{watchlistAnalysisMessages[data.locale].title}
		</a>
		<a class="button" href={resolve('/market-data')}>{market.title}</a>
	</div>
</div>

{#if form?.error}
	<p class="status-message negative" role="alert">{t.errors[form.error]}</p>
{:else if feedback}
	<p class="status-message" role="status">{feedback}</p>
{/if}

<div class="watchlist-layout">
	<section class="panel" aria-labelledby="watchlist-add">
		<div class="panel-head"><h2 id="watchlist-add" class="research-section-title">{t.add}</h2></div>
		<form class="panel-body add-form" method="post" action="?/add">
			<label>
				{market.provider}
				<select name="provider" value={form?.values?.provider ?? 'jquants'}>
					<option value="jquants">{ui.JP} · {providerNames.jquants}</option>
					<option value="eodhd">{ui.US} · {providerNames.eodhd}</option>
				</select>
			</label>
			<label>
				{t.symbols}
				<textarea
					name="symbols"
					rows="5"
					value={form?.values?.symbols ?? ''}
					maxlength={data.inputLength}
					aria-describedby="watchlist-symbol-help"
					spellcheck="false"
					autocapitalize="characters"
					autocomplete="off"
					required
				></textarea>
			</label>
			<p id="watchlist-symbol-help" class="small muted">{t.help}</p>
			<button class="button primary" type="submit">{t.add}</button>
		</form>
	</section>

	<section class="panel" aria-labelledby="watchlist-entries">
		<div class="panel-head">
			<h2 id="watchlist-entries" class="research-section-title">{t.entries}</h2>
		</div>
		{#if data.entries.length}
			<div class="table-wrap">
				<table class="table" aria-labelledby="watchlist-entries">
					<thead>
						<tr>
							<th scope="col">{market.symbol}</th>
							<th scope="col">{t.status}</th>
							<th scope="col">{t.actions}</th>
						</tr>
					</thead>
					<tbody>
						{#each data.entries as entry (`${entry.provider}:${entry.symbol}`)}
							{@const toggle = entry.enabled ? 'pause' : 'resume'}
							<tr>
								<td>
									<strong>{entry.symbol}</strong>
									<div class="small muted">{providerNames[entry.provider]}</div>
								</td>
								<td>{entry.enabled ? t.enabled : t.paused}</td>
								<td>
									<form class="row-actions" method="post" action="?/update">
										<input type="hidden" name="provider" value={entry.provider} />
										<input type="hidden" name="symbol" value={entry.symbol} />
										<button
											class="button"
											type="submit"
											name="operation"
											value={toggle}
											aria-label={`${t[toggle]} ${entry.symbol}`}>{t[toggle]}</button
										>
										<button
											class="button"
											type="submit"
											name="operation"
											value="remove"
											aria-label={`${t.remove} ${entry.symbol}`}>{t.remove}</button
										>
									</form>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<p class="empty">{t.empty}</p>
		{/if}
	</section>
</div>

<section class="panel scan-history" aria-labelledby="watchlist-scans">
	<div class="panel-head">
		<h2 id="watchlist-scans" class="research-section-title">{t.scans}</h2>
	</div>
	{#if data.scans.length}
		<div class="table-wrap">
			<table class="table" aria-labelledby="watchlist-scans">
				<thead
					><tr
						><th scope="col">{t.session}</th><th scope="col">{market.provider}</th><th scope="col"
							>{t.status}</th
						></tr
					></thead
				>
				<tbody>
					{#each data.scans as scan (scan.id)}
						<tr>
							<td><time datetime={scan.sessionDate}>{scan.sessionDate}</time></td>
							<td
								>{providerNames[scan.provider]}
								<span class="small muted">{t.modes[scan.mode]}</span></td
							>
							<td>{t.scanStatus[scan.status]}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else}
		<p class="empty">{t.noScans}</p>
	{/if}
</section>

<style>
	.watchlist-links {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.scan-history {
		margin-block-start: 16px;
	}
	.watchlist-layout {
		display: grid;
		grid-template-columns: minmax(260px, 1fr) minmax(0, 1.75fr);
		align-items: start;
		gap: 16px;
	}
	.add-form {
		display: grid;
		gap: 12px;
		justify-items: start;
	}
	label {
		display: grid;
		gap: 6px;
		width: 100%;
		font-weight: 650;
	}
	select,
	textarea {
		width: 100%;
		padding: 9px 11px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		font: inherit;
		font-weight: 400;
	}
	textarea {
		resize: vertical;
	}
	.row-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.row-actions .button {
		padding-inline: 10px;
	}
	@media (max-width: 850px) {
		.watchlist-layout {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
