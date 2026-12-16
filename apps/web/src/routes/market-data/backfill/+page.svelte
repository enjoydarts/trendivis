<script lang="ts">
	import { resolve } from '$app/paths';
	import Icon from '$lib/components/Icon.svelte';
	import { number } from '$lib/ui';
	import { backfillMessages } from './messages';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let locale = $derived(data.locale);
	let t = $derived(backfillMessages[locale]);
	let profile = $derived(
		form?.values?.profile === 'light' ? ('light' as const) : ('free' as const)
	);
	let eligible = $derived(data.ranges?.[profile]);
	let draftChanged = $state(false);
	let preview = $derived(draftChanged ? null : form?.preview);
	let failure = $derived(form?.previewError ?? form?.controlError);
	let run = $derived(data.run);
	let canControl = $derived(data.mode !== 'disabled');
	let dateFormatter = $derived(
		new Intl.DateTimeFormat(locale, {
			dateStyle: 'medium',
			timeStyle: 'medium',
			hourCycle: 'h23',
			timeZone: 'Asia/Tokyo'
		})
	);

	const route = '/market-data/backfill';

	function label(map: Readonly<Record<string, string>>, key: string, fallback: string) {
		return Object.hasOwn(map, key) ? map[key] : fallback;
	}

	function planParams(runId: string, page: number) {
		const params = new URLSearchParams({ run: runId });
		if (page > 1) params.set('page', String(page));
		return params;
	}

	function planPath(runId: string, page: number) {
		return `${route}?${planParams(runId, page)}#backfill-progress` as const;
	}

	function controlAction(action: 'start' | 'continue' | 'pause', runId: string) {
		return `?/${action}&${planParams(runId, data.page)}#backfill-progress`;
	}
</script>

<svelte:head><title>{t.title} · Trendivis</title></svelte:head>

<a class="text-link breadcrumb" href={resolve('/market-data')}>
	<Icon name="back" size={16} />
	{t.back}
</a>

<div class="page-heading research-page-header">
	<div>
		<h1>{t.title}</h1>
		<p>{t.description}</p>
	</div>
</div>

{#snippet stamp(value: number | null)}
	{#if value !== null}
		{@const date = new Date(value)}
		<time datetime={date.toISOString()}>{dateFormatter.format(date)}</time>
	{:else}—{/if}
{/snippet}

<div class="panel-stack">
	<section class="panel" aria-labelledby="backfill-settings-heading">
		<div class="panel-head">
			<h2 id="backfill-settings-heading" class="research-section-title">{t.settings}</h2>
			<span class="small muted">{t.mode} · <strong>{t.modes[data.mode]}</strong></span>
		</div>
		<div class="panel-body settings-body">
			<p class="small muted">
				{data.mode === 'disabled'
					? t.modeDisabled
					: data.mode === 'fixture'
						? t.modeFixture
						: t.modeLive}
			</p>
			{#if data.latestReadySession}
				<p class="small muted">
					{t.latestReady}
					<time class="numeric" datetime={data.latestReadySession}>{data.latestReadySession}</time>
				</p>
			{/if}
			{#if failure}
				<p class="negative" role="alert">{label(t.errors, failure, t.errors.unavailable)}</p>
			{/if}
			{#if canControl}<form
					class="settings"
					method="post"
					action={run ? `?/preview&${planParams(run.runId, data.page)}` : '?/preview'}
					enctype="multipart/form-data"
					onchange={() => {
						draftChanged = true;
					}}
				>
					<label>
						{t.profile}
						<select name="profile" bind:value={profile} aria-describedby="backfill-profile-help">
							<option value="free">{t.profiles.free}</option>
							<option value="light">{t.profiles.light}</option>
						</select>
					</label>
					<label>
						{t.from}
						<input
							type="date"
							name="from"
							value={form?.values?.from ?? ''}
							min={eligible?.from}
							max={eligible?.to}
							aria-describedby="backfill-profile-help"
							required
						/>
					</label>
					<label>
						{t.to}
						<input
							type="date"
							name="to"
							value={form?.values?.to ?? ''}
							min={eligible?.from}
							max={eligible?.to}
							aria-describedby="backfill-profile-help"
							required
						/>
					</label>
					<div class="profile-help small muted" id="backfill-profile-help">
						<p>{profile === 'free' ? t.freeHint : t.lightHint}</p>
						{#if eligible}
							<p>
								{t.eligible} <time class="numeric" datetime={eligible.from}>{eligible.from}</time> –
								<time class="numeric" datetime={eligible.to}>{eligible.to}</time>
							</p>
						{/if}
					</div>
					<label class="calendar-field">
						{t.calendar}
						<input
							type="file"
							name="calendar"
							accept=".csv,text/csv"
							aria-describedby="backfill-calendar-help"
						/>
						<span class="small muted" id="backfill-calendar-help">{t.calendarHint}</span>
					</label>
					<div class="settings-submit">
						<button class="button primary" type="submit">{t.preview}</button>
					</div>
				</form>{/if}
		</div>
	</section>

	{#if preview}
		<section class="panel" aria-labelledby="backfill-preview-heading">
			<div class="panel-head">
				<h2 id="backfill-preview-heading" class="research-section-title">{t.previewHeading}</h2>
			</div>
			<div class="panel-body details">
				<dl class="metrics">
					<div>
						<dt>{t.selectedDates}</dt>
						<dd>
							<time datetime={preview.from}>{preview.from}</time> –
							<time datetime={preview.to}>{preview.to}</time>
						</dd>
					</div>
					<div>
						<dt>{t.sessions}</dt>
						<dd class="numeric">{number(preview.sessionCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.existing}</dt>
						<dd class="numeric">{number(preview.existingScanCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.existingComplete}</dt>
						<dd class="numeric">{number(preview.existingCompleteCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.calendarSource}</dt>
						<dd>{preview.calendarSource === 'jquants-calendar-csv' ? t.supplied : t.builtIn}</dd>
					</div>
					<div>
						<dt>{t.calendarRange}</dt>
						<dd>
							<time datetime={preview.coverageFrom}>{preview.coverageFrom}</time> –
							<time datetime={preview.coverageTo}>{preview.coverageTo}</time>
						</dd>
					</div>
					<div>
						<dt>{t.expires}</dt>
						<dd>{@render stamp(preview.expiresAt)}</dd>
					</div>
				</dl>
				{#if preview.calendarSource === 'jquants-calendar-csv' && preview.calendarHash}
					<p class="small muted digest">{t.calendarHash} <code>{preview.calendarHash}</code></p>
				{/if}
				<details>
					<summary id="preview-date-list">{t.viewDates}</summary>
					<!-- Give keyboard users a focus target for the scrollable dates. -->
					<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
					<div class="preview-dates" role="region" aria-labelledby="preview-date-list" tabindex="0">
						<ul class="date-list">
							{#each preview.sessionDates as date (date)}
								<li class="numeric"><time datetime={date}>{date}</time></li>
							{/each}
						</ul>
					</div>
				</details>
				{#if canControl}
					<form method="post" action="?/confirm" class="confirm">
						<input type="hidden" name="previewId" value={preview.previewId} />
						<p class="small muted">{t.confirmHint}</p>
						<button class="button primary" type="submit">{t.confirm}</button>
					</form>
				{/if}
			</div>
		</section>
	{/if}

	<section class="panel" aria-labelledby="backfill-progress">
		<div class="panel-head">
			<h2 id="backfill-progress" class="research-section-title">{t.progress}</h2>
			{#if run}<a
					class="text-link"
					href={resolve(planPath(run.runId, data.page))}
					data-sveltekit-reload>{t.refresh}</a
				>{/if}
		</div>
		{#if run}
			<div class="panel-body details">
				<dl class="metrics">
					<div>
						<dt>{t.status}</dt>
						<dd>{t.statuses[run.status]}</dd>
					</div>
					<div>
						<dt>{t.selectedDates}</dt>
						<dd>
							<time datetime={run.from}>{run.from}</time> – <time datetime={run.to}>{run.to}</time>
						</dd>
					</div>
					<div>
						<dt>{t.completed}</dt>
						<dd class="numeric">
							{number(run.completedCount, locale)} / {number(run.sessionCount, locale)}
						</dd>
					</div>
					<div>
						<dt>{t.partial}</dt>
						<dd class="numeric">{number(run.partialCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.failed}</dt>
						<dd class="numeric">{number(run.failedCount, locale)}</dd>
					</div>
					<div>
						<dt>{t.current}</dt>
						<dd>
							{#if data.currentDate}<time class="numeric" datetime={data.currentDate}
									>{data.currentDate}</time
								>{:else}—{/if}
						</dd>
					</div>
					<div>
						<dt>{t.available}</dt>
						<dd>{@render stamp(run.status === 'running' ? run.availableAt : null)}</dd>
					</div>
					<div>
						<dt>{t.updated}</dt>
						<dd>{@render stamp(run.updatedAt)}</dd>
					</div>
					{#if run.waitReason}
						<div>
							<dt>{t.waiting}</dt>
							<dd>{label(t.waitReasons, run.waitReason, t.waitReasons.blocked)}</dd>
						</div>
					{/if}
				</dl>
				{#if canControl && (run.status === 'running' || run.status === 'paused')}
					{@const operation =
						run.status === 'running' ? 'pause' : run.startedAt === null ? 'start' : 'continue'}
					<form method="post" action={controlAction(operation, run.runId)}>
						<input type="hidden" name="runId" value={run.runId} />
						<button class="button" class:primary={operation !== 'pause'} type="submit"
							>{t[operation]}</button
						>
					</form>
				{/if}
			</div>
			{#if data.dates.length}
				<!-- Give keyboard users a focus target for the horizontal scroll area. -->
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div class="table-wrap" role="region" aria-labelledby="backfill-date-caption" tabindex="0">
					<table class="table dates">
						<caption id="backfill-date-caption">{t.dateTable}</caption>
						<thead>
							<tr
								><th scope="col">{t.tradingDate}</th><th scope="col">{t.status}</th><th scope="col"
									>{t.scan}</th
								><th scope="col">{t.available}</th></tr
							>
						</thead>
						<tbody>
							{#each data.dates as row (row.ordinal)}
								<tr>
									<th scope="row" class="numeric"
										><time datetime={row.sessionDate}>{row.sessionDate}</time></th
									>
									<td>{t.statuses[row.status]}</td>
									<td>{row.scanId ? (row.backfillOwned ? t.backfillScan : t.existingScan) : '—'}</td
									>
									<td>{@render stamp(row.availableAt)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
			{#if data.totalPages > 1}
				<nav class="panel-body pagination" aria-label={t.pagination}>
					{#if data.page > 1}<a
							class="button"
							rel="prev"
							href={resolve(planPath(run.runId, data.page - 1))}>{t.previous}</a
						>{/if}
					<span class="small muted" aria-current="page"
						>{t.page(number(data.page, locale), number(data.totalPages, locale))}</span
					>
					{#if data.page < data.totalPages}<a
							class="button"
							rel="next"
							href={resolve(planPath(run.runId, data.page + 1))}>{t.next}</a
						>{/if}
				</nav>
			{/if}
		{:else}
			<p class="panel-body muted">{t.noRun}</p>
		{/if}
	</section>
</div>

<style>
	.breadcrumb {
		justify-content: flex-start;
	}
	.settings-body,
	.details,
	.confirm {
		display: grid;
		gap: 12px;
	}
	.confirm {
		justify-items: start;
	}
	.settings {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 12px 16px;
	}
	label {
		display: grid;
		min-width: 0;
		gap: 5px;
		font-size: 13px;
		font-weight: 650;
	}
	select,
	input:not([type='hidden']) {
		width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 8px 10px;
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--border);
		border-radius: 8px;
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
	.profile-help,
	.calendar-field,
	.settings-submit {
		grid-column: 1 / -1;
	}
	.profile-help p + p {
		margin-top: 4px;
	}
	.calendar-field span {
		font-weight: 400;
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 145px), 1fr));
		gap: 10px 16px;
		margin: 0;
	}
	dt {
		color: var(--muted);
		font-size: 12px;
	}
	dd {
		margin: 2px 0 0;
		font-size: 13px;
		font-weight: 650;
	}
	.digest {
		overflow-wrap: anywhere;
	}
	summary {
		min-height: 44px;
		align-content: center;
		cursor: pointer;
		font-size: 13px;
		font-weight: 650;
	}
	.preview-dates {
		max-height: 16rem;
		overflow: auto;
		padding: 8px;
		border: 1px solid var(--border);
	}
	.date-list {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
		gap: 6px 10px;
		list-style: none;
		padding: 0;
		margin: 0;
		font-size: 13px;
	}
	.dates {
		min-width: 500px;
	}
	.dates caption {
		text-align: start;
		padding: 9px 18px;
		font-weight: 650;
	}
	.dates tbody th {
		text-align: start;
	}
	.pagination {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
	}
	@media (max-width: 660px) {
		.settings {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.settings label:has(select) {
			grid-column: 1 / -1;
		}
	}
</style>
