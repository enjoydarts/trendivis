<script lang="ts">
	import type { OwnerCsvMetadata } from '@trendivis/providers';
	import { messages, type Locale } from '$lib/ui';
	import { csvMessages } from './messages';

	let { metadata, locale }: { metadata: OwnerCsvMetadata; locale: Locale } = $props();
	let t = $derived(csvMessages[locale]);
	let ui = $derived(messages[locale]);
</script>

<dl class="dataset-details">
	<div>
		<dt>{t.market}</dt>
		<dd>{ui[metadata.market]}</dd>
	</div>
	<div>
		<dt>{t.mic}</dt>
		<dd>{metadata.mic === 'XXXX' ? t.unknownMic : metadata.mic}</dd>
	</div>
	<div>
		<dt>{t.asset}</dt>
		<dd>{t.assets[metadata.asset]}</dd>
	</div>
	<div>
		<dt>{t.currency}</dt>
		<dd>{metadata.currency}</dd>
	</div>
	<div>
		<dt>{t.timezone}</dt>
		<dd>{metadata.timezone}</dd>
	</div>
	<div>
		<dt>{t.basis}</dt>
		<dd>{t.bases[metadata.basis]}</dd>
	</div>
	<div>
		<dt>{t.adjustedCloseBasis}</dt>
		<dd>{metadata.adjustedCloseBasis ? t.bases[metadata.adjustedCloseBasis] : t.absent}</dd>
	</div>
	<div>
		<dt>{t.volumeBasis}</dt>
		<dd>{metadata.volumeBasis ? t.bases[metadata.volumeBasis] : t.absent}</dd>
	</div>
</dl>

<style>
	.dataset-details {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
		gap: 12px 16px;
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
		overflow-wrap: anywhere;
	}
</style>
