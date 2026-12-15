<script lang="ts">
	import AiRunDetails from '$lib/insights/AiRunDetails.svelte';
	let { data } = $props();
</script>

<svelte:head><title>{data.result?.headline.text ?? '分析の詳細'} · Trendivis</title></svelte:head>

<AiRunDetails {data} />
