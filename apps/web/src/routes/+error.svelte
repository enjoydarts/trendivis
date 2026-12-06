<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { messages } from '$lib/ui';
	let t = $derived(messages[page.data.locale ?? 'en']);
</script>

<svelte:head><title>{page.status} · Trendivis</title></svelte:head>

<div class="error-content">
	<h1>{page.status === 404 ? t.missingTitle : t.errorTitle}</h1>
	<p class="muted">{t.errorBody}</p>
	<button class="button" type="button" onclick={() => window.location.reload()}>{t.reload}</button>
	<a class="text-link" href={resolve('/')} style="margin-inline-start: 12px">{t.overview}</a>
</div>
