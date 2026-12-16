<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { messages } from '$lib/ui';
	let t = $derived(messages[page.data.locale ?? 'en']);
</script>

<svelte:head><title>{page.status} · Trendivis</title></svelte:head>

<section class="error-content panel panel-body" aria-labelledby="error-title">
	<header class="research-page-header">
		<div>
			<h1 id="error-title">{page.status === 404 ? t.missingTitle : t.errorTitle}</h1>
			<p>{t.errorBody}</p>
		</div>
	</header>
	<div class="research-page-actions">
		<button class="button primary" type="button" onclick={() => window.location.reload()}
			>{t.reload}</button
		>
		<a class="button" href={resolve('/')}>{t.overview}</a>
	</div>
</section>
