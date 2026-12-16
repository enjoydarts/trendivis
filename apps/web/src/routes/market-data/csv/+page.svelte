<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import type { Market } from '@trendivis/contracts';
	import type { CsvPriceIssue } from '@trendivis/providers';
	import Icon from '$lib/components/Icon.svelte';
	import type { MarketCsvPreview, MarketCsvReceipt } from '$lib/server/market-csv-import-store';
	import { localDateTime, messages, number } from '$lib/ui';
	import CsvDatasetDetails from './CsvDatasetDetails.svelte';
	import { csvMessages } from './messages';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(csvMessages[locale]);
	let ui = $derived(messages[locale]);
	const exchanges = {
		JP: ['XTKS', 'XXXX'],
		US: ['XNAS', 'XNYS', 'ARCX', 'BATS', 'XASE', 'XXXX']
	} as const;
	const counts = ['new', 'unchanged', 'corrected'] as const;
	const fields = ['open', 'high', 'low', 'close', 'volume', 'adjustedClose'] as const;
	const previewPath = '/api/v1/market-csv/preview';
	const commitPath = '/api/v1/market-csv/commit';
	const searchPath = '/market-data?source=csv';
	type Failure = { code?: string; issues?: CsvPriceIssue[] };

	let ready = $state(false);
	let market = $state<Market | ''>('');
	let mic = $state('');
	let basis = $state('');
	let file = $state.raw<File | null>(null);
	let phase = $state<'preview' | 'commit' | null>(null);
	let preview = $state.raw<MarketCsvPreview | null>(null);
	let receipt = $state.raw<MarketCsvReceipt | null>(null);
	let failure = $state.raw<Failure | null>(null);
	let confirmStorage = $state(false);
	let allowCorrections = $state(false);
	let status = $derived(
		phase === 'preview'
			? t.previewing
			: phase === 'commit'
				? t.saving
				: receipt
					? t.saved
					: preview && !failure
						? t.previewReady
						: ''
	);

	onMount(() => {
		ready = true;
	});

	function clearPreview() {
		preview = null;
		confirmStorage = false;
		allowCorrections = false;
	}

	function changeInputs() {
		clearPreview();
		failure = null;
		receipt = null;
	}

	function fileChanged(event: Event & { currentTarget: HTMLInputElement }) {
		file = event.currentTarget.files?.[0] ?? null;
	}

	function failureMessage(code: string | undefined) {
		return code && Object.hasOwn(t.errors, code)
			? t.errors[code as keyof typeof t.errors]
			: t.unavailable;
	}

	async function upload<Result>(path: typeof previewPath | typeof commitPath, body: FormData) {
		const response = await fetch(resolve(path), {
			method: 'POST',
			credentials: 'same-origin',
			redirect: 'error',
			cache: 'no-store',
			body
		});
		if (!response.ok) {
			const payload = (await response.json().catch(() => null)) as { error?: Failure } | null;
			failure = payload?.error ?? { code: response.status === 413 ? 'file_too_large' : undefined };
			if (
				path === commitPath &&
				(response.status === 404 || response.status === 409 || response.status === 410)
			)
				clearPreview();
			return null;
		}
		return (await response.json()) as Result;
	}

	async function previewFile(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		if (!ready || phase || !file) return;
		changeInputs();
		if (file.size > 1024 * 1024) {
			failure = { code: 'file_too_large' };
			return;
		}
		const body = new FormData(event.currentTarget);
		for (const field of ['adjustedCloseBasis', 'volumeBasis']) {
			if (!body.get(field)) body.delete(field);
		}
		phase = 'preview';
		try {
			preview = await upload<MarketCsvPreview>(previewPath, body);
		} catch {
			failure = {};
		} finally {
			phase = null;
		}
	}

	async function commitFile(event: SubmitEvent) {
		event.preventDefault();
		if (
			!ready ||
			phase ||
			!file ||
			!preview ||
			!confirmStorage ||
			(preview.counts.corrected > 0 && !allowCorrections)
		)
			return;
		failure = null;
		const body = new FormData();
		body.set('file', file);
		body.set('previewId', preview.previewId);
		body.set('confirmStorage', 'true');
		body.set('allowCorrections', allowCorrections ? 'true' : 'false');
		phase = 'commit';
		try {
			receipt = await upload<MarketCsvReceipt>(commitPath, body);
			if (receipt) clearPreview();
		} catch {
			failure = {};
		} finally {
			phase = null;
		}
	}
</script>

<svelte:head><title>{t.importTitle} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve(searchPath)}>
	<Icon name="back" size={16} />
	{t.backToSearch}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.importTitle}</h1>
		<p>{t.description}</p>
	</div>
</div>

<div class="panel-stack">
	<section class="panel" aria-labelledby="csv-file-heading">
		<div class="panel-head">
			<h2 id="csv-file-heading" class="research-section-title">{t.file}</h2>
		</div>
		<form
			class="panel-body"
			method="post"
			enctype="multipart/form-data"
			onsubmit={previewFile}
			onchange={changeInputs}
		>
			<fieldset class="input-grid" disabled={!ready || phase !== null}>
				<div class="file-field">
					<label
						>{t.file}
						<input
							type="file"
							name="file"
							accept=".csv,text/csv"
							required
							aria-describedby="csv-file-help"
							onchange={fileChanged}
						/>
					</label>
					<p class="muted small" id="csv-file-help">{t.fileHelp}</p>
				</div>
				<label
					>{t.market}
					<select
						name="market"
						required
						bind:value={market}
						onchange={() => {
							mic = '';
						}}
					>
						<option value="" disabled>{t.select}</option>
						<option value="JP">{ui.JP}</option>
						<option value="US">{ui.US}</option>
					</select>
				</label>
				<label
					>{t.mic}
					<select name="mic" required bind:value={mic} disabled={!market}>
						<option value="" disabled>{t.select}</option>
						{#if market}
							{#each exchanges[market] as exchange (exchange)}
								<option value={exchange}>{exchange === 'XXXX' ? t.unknownMic : exchange}</option>
							{/each}
						{/if}
					</select>
				</label>
				<label
					>{t.asset}
					<select name="asset" required>
						<option value="" disabled selected>{t.select}</option>
						{#each Object.entries(t.assets) as [value, label] (value)}
							<option {value}>{label}</option>
						{/each}
					</select>
				</label>
				<label
					>{t.basis}
					<select name="basis" required bind:value={basis}>
						<option value="" disabled>{t.select}</option>
						{#each Object.entries(t.bases) as [value, label] (value)}
							<option {value}>{label}</option>
						{/each}
					</select>
				</label>
				{#if basis === 'raw'}
					<label
						>{t.adjustedCloseBasis}
						<select name="adjustedCloseBasis">
							<option value="">{t.absent}</option>
							<option value="split_adjusted">{t.bases.split_adjusted}</option>
							<option value="total_return_adjusted">{t.bases.total_return_adjusted}</option>
						</select>
					</label>
				{/if}
				<label
					>{t.volumeBasis}
					<select name="volumeBasis">
						<option value="">{t.absent}</option>
						<option value="raw">{t.bases.raw}</option>
						<option value="split_adjusted">{t.bases.split_adjusted}</option>
					</select>
				</label>
				<div class="preview-action">
					<button class="button primary" type="submit">{t.preview}</button>
				</div>
			</fieldset>
		</form>
	</section>

	<p class="feedback muted" role="status">{status}</p>
	{#if failure}
		<div class="panel panel-body" role="alert">
			{#if failure.issues?.length}
				<ul class="issues">
					{#each failure.issues.slice(0, 10) as issue, index (`${issue.line}:${issue.field}:${index}`)}
						<li>
							{#if issue.line !== null}{t.line} {number(issue.line, locale)} ·
							{/if}
							{#if issue.field && /^[A-Za-z_]+$/.test(issue.field)}{t.issueColumn}
								<code>{issue.field}</code> ·
							{/if}
							{failureMessage(issue.code)}
						</li>
					{/each}
				</ul>
			{:else}
				<p>{failureMessage(failure.code)}</p>
			{/if}
		</div>
	{/if}

	{#if preview}
		<section class="panel" aria-labelledby="csv-preview-heading">
			<div class="panel-head">
				<div>
					<h2 id="csv-preview-heading" class="research-section-title">{t.previewTitle}</h2>
					<p class="small muted">{preview.label}</p>
				</div>
			</div>
			<div class="panel-body preview-details">
				<CsvDatasetDetails metadata={preview.metadata} {locale} />
				<dl class="counts">
					<div>
						<dt>{t.dates}</dt>
						<dd>
							<time datetime={preview.firstDate}>{preview.firstDate}</time> –
							<time datetime={preview.lastDate}>{preview.lastDate}</time>
						</dd>
					</div>
					<div>
						<dt>{t.totalRows}</dt>
						<dd class="numeric">{number(preview.rowCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.symbols}</dt>
						<dd class="numeric">{number(preview.symbolCount, locale)}</dd>
					</div>
					{#each counts as kind (kind)}<div>
							<dt>{t.classes[kind]}</dt>
							<dd class="numeric">{number(preview.counts[kind], locale)}</dd>
						</div>{/each}
				</dl>
				<p class="small muted">
					{t.expires}
					<time datetime={preview.expiresAt}
						>{localDateTime(preview.expiresAt, preview.metadata.timezone, locale)} · {preview
							.metadata.timezone}</time
					>
				</p>
			</div>
			<!-- The preview table needs a focus target for keyboard scrolling. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="table-wrap" role="region" aria-labelledby="csv-preview-sample" tabindex="0">
				<table class="table preview-table">
					<caption id="csv-preview-sample">
						{t.sample}
						{#if preview.sample.length < preview.rowCount}
							<span class="small muted"
								>{t.sampleLimited(
									number(preview.sample.length, locale),
									number(preview.rowCount, locale)
								)}</span
							>
						{/if}
					</caption>
					<thead
						><tr>
							<th scope="col">{t.symbol}</th><th scope="col">{t.session}</th>
							{#each fields as field (field)}<th scope="col">{t[field]}</th>{/each}
							<th scope="col">{t.classification}</th>
						</tr></thead
					>
					<tbody>
						{#each preview.sample as row (`${row.symbol}:${row.session}`)}
							<tr>
								<th scope="row" class="numeric">{row.symbol}</th>
								<td class="numeric"><time datetime={row.session}>{row.session}</time></td>
								{#each fields as field (field)}<td class="numeric">{row[field] ?? '—'}</td>{/each}
								<td class:warning={row.classification === 'corrected'}
									>{t.classes[row.classification]}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<form
				class="panel-body confirmation"
				method="post"
				enctype="multipart/form-data"
				onsubmit={commitFile}
			>
				<fieldset disabled={phase !== null}>
					<label class="checkbox"
						><input
							type="checkbox"
							bind:checked={confirmStorage}
							required
						/>{t.confirmStorage}</label
					>
					{#if preview.counts.corrected > 0}
						<label class="checkbox"
							><input
								type="checkbox"
								bind:checked={allowCorrections}
								required
							/>{t.allowCorrections}</label
						>
					{/if}
					<button
						class="button primary"
						type="submit"
						disabled={!confirmStorage || (preview.counts.corrected > 0 && !allowCorrections)}
						>{t.confirm}</button
					>
				</fieldset>
			</form>
		</section>
	{/if}

	{#if receipt}
		<section class="panel" aria-labelledby="csv-receipt-heading">
			<div class="panel-head">
				<h2 id="csv-receipt-heading" class="research-section-title">{t.receipt}</h2>
			</div>
			<div class="panel-body receipt">
				{#if receipt.counts.new + receipt.counts.corrected === 0}<p>{t.unchangedReceipt}</p>{/if}
				<dl class="counts">
					<div>
						<dt>{t.totalRows}</dt>
						<dd class="numeric">{number(receipt.rowCount, locale)}</dd>
					</div>
					{#each counts as kind (kind)}<div>
							<dt>{t.classes[kind]}</dt>
							<dd class="numeric">{number(receipt.counts[kind], locale)}</dd>
						</div>{/each}
					<div>
						<dt>{t.commitAt} (UTC)</dt>
						<dd>
							<time datetime={receipt.committedAt}
								>{localDateTime(receipt.committedAt, 'UTC', locale)}</time
							>
						</dd>
					</div>
					<div class="receipt-id">
						<dt>{t.receiptId}</dt>
						<dd><code>{receipt.importId}</code></dd>
					</div>
				</dl>
				{#if receipt.instrumentIds.length === 1}
					<a
						class="text-link"
						href={resolve('/market-data/csv/[id]', { id: receipt.instrumentIds[0] })}
						>{t.viewChart}<Icon name="arrow" size={16} /></a
					>
				{/if}
				<a class="text-link" href={resolve(searchPath)}
					>{t.viewSeries}<Icon name="arrow" size={16} /></a
				>
			</div>
		</section>
	{/if}
</div>

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	fieldset {
		min-width: 0;
		border: 0;
		padding: 0;
		margin: 0;
	}
	.input-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px 16px;
	}
	.file-field,
	.preview-action {
		grid-column: 1 / -1;
	}
	.file-field p {
		margin-top: 5px;
	}
	label {
		display: grid;
		min-width: 0;
		gap: 5px;
		font-size: 13px;
		font-weight: 650;
	}
	input:not([type='checkbox']),
	select {
		min-width: 0;
		width: 100%;
		min-height: 44px;
		padding: 8px 10px;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--bg);
		color: var(--text);
		font: inherit;
	}
	input[type='file']::file-selector-button {
		margin-inline-end: 8px;
		padding: 4px 8px;
		border: 1px solid var(--border);
		border-radius: 5px;
		background: var(--surface);
		color: var(--text);
		font: inherit;
	}
	.feedback:empty {
		position: absolute;
	}
	.issues {
		margin: 0;
		padding-inline-start: 20px;
	}
	.issues li + li {
		margin-top: 6px;
	}
	.preview-details,
	.receipt {
		display: grid;
		gap: 12px;
	}
	.counts {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 18px;
		margin: 0;
	}
	.counts dt {
		color: var(--muted);
		font-size: 12px;
	}
	.counts dd {
		margin: 2px 0 0;
		font-size: 13px;
		font-weight: 650;
	}
	.preview-table {
		min-width: 710px;
	}
	.preview-table caption {
		text-align: left;
		padding: 9px 18px;
		font-weight: 650;
	}
	.preview-table caption span {
		margin-inline-start: 8px;
		font-weight: 500;
	}
	.preview-table td,
	.preview-table th {
		white-space: nowrap;
	}
	.confirmation {
		border-top: 1px solid var(--border);
	}
	.confirmation fieldset {
		display: grid;
		gap: 8px;
		justify-items: start;
	}
	.checkbox {
		display: flex;
		align-items: center;
		min-height: 44px;
		gap: 9px;
		cursor: pointer;
	}
	.checkbox input {
		flex: none;
		width: 18px;
		height: 18px;
		accent-color: var(--brand);
	}
	.receipt {
		justify-items: start;
	}
	.receipt-id {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	@media (max-width: 700px) {
		.input-grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	@media (max-width: 370px) {
		.input-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
