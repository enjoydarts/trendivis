<script lang="ts">
	import { resolve } from '$app/paths';
	import type { PageProps } from './$types';
	let { form }: PageProps = $props();
	const result = $derived(
		form as {
			preview?: string;
			errors?: { index: number; reason: string }[];
			imported?: number;
			error?: string;
		} | null
	);
	type PreviewRow = {
		index: number;
		item: {
			id: string;
			title: string;
			source: string;
			publishedAt: string;
			url: string;
			entities: { market: string; instrumentId: string }[];
		};
	};
	const rows = $derived.by((): PreviewRow[] => {
		try {
			return result?.preview ? (JSON.parse(result.preview) as PreviewRow[]) : [];
		} catch {
			return [];
		}
	});
</script>

<svelte:head><title>関連記事の取り込み · Trendivis</title></svelte:head>
<div class="news-import-page">
	<header class="research-page-header">
		<div>
			<a class="text-link" href={resolve('/market-data')}>市場データ</a>
			<h1>関連記事の取り込み</h1>
			<p>Trendivis 用の JSON 配列を確認してから保存します。記事 URL は表示用です。</p>
		</div>
	</header>
	{#if result?.imported !== undefined}<p class="workspace-notice" role="status">
			{result.imported}件を保存しました。
		</p>{/if}
	{#if result?.error}<p class="workspace-notice" role="alert">
			プレビューを作成できませんでした。JSON と形式を確認してください。 ({result.error})
		</p>{/if}
	<form class="panel panel-body" method="POST" action="?/preview" enctype="multipart/form-data">
		<label
			>JSON ファイル <input
				name="file"
				type="file"
				accept="application/json,.json"
				required
			/></label
		>
		<button class="button primary">プレビュー</button>
	</form>
	{#if result?.preview}
		<section class="panel" aria-labelledby="preview-heading">
			<div class="panel-head">
				<h2 id="preview-heading" class="research-section-title">保存前の確認 · {rows.length}件</h2>
			</div>
			<div class="panel-body">
				{#if result.errors?.length}<p>{result.errors.length}行は形式エラーのため除外します。</p>
					<ul>
						{#each result.errors as issue (issue.index)}<li>
								行 {issue.index + 1}: {issue.reason}
							</li>{/each}
					</ul>{/if}
				<ul>
					{#each rows as row (row.item.id)}<li>
							<strong>{row.item.title}</strong><span
								>{row.item.source} · {row.item.publishedAt}</span
							><small
								>{row.item.entities
									.map((entity) => `${entity.market} ${entity.instrumentId}`)
									.join('、')}</small
							>
						</li>{/each}
				</ul>
				<form method="POST" action="?/confirm">
					<input type="hidden" name="preview" value={result.preview} />
					<button class="button primary" type="submit" disabled={!rows.length}>確認して保存</button>
				</form>
			</div>
		</section>
	{/if}
</div>

<style>
	.news-import-page {
		max-width: 760px;
		margin-inline: auto;
	}
	header p,
	li span,
	li small {
		color: var(--muted);
	}
	.news-import-page > form,
	form:not(.panel) {
		display: grid;
		gap: 14px;
		margin: 18px 0;
	}
	label {
		display: grid;
		gap: 8px;
	}
	ul {
		list-style: none;
		padding: 0;
	}
	li {
		display: grid;
		gap: 4px;
		padding: 12px 0;
		border-bottom: 1px solid var(--border);
	}
</style>
