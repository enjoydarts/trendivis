import type { Bar, Instrument } from '@trendivis/contracts';

export interface Manifest {
	instrument_id: string;
	year: number;
	revision: string;
	object_key: string;
	sha256: string;
}

interface HistoryPutOptions {
	sha256: string;
	onlyIf: { etagDoesNotMatch: string };
	httpMetadata: { contentType: string; contentEncoding: string };
}

export interface HistoryBucket {
	put(key: string, value: ArrayBuffer, options: HistoryPutOptions): Promise<object | null>;
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

async function sha256(data: ArrayBuffer): Promise<string> {
	const hash = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}

export async function storeHistory(
	bucket: HistoryBucket,
	instrument: Instrument,
	bars: Bar[],
	revision: string
): Promise<Manifest[]> {
	const years = new Map<number, Bar[]>();
	for (const bar of bars) {
		const year = Number(bar.session.slice(0, 4));
		const yearBars = years.get(year) ?? [];
		yearBars.push(bar);
		years.set(year, yearBars);
	}

	const manifests: Manifest[] = [];
	for (const [year, yearBars] of years) {
		const stream = new Blob([JSON.stringify(yearBars)]).stream();
		const compressed = await new Response(
			stream.pipeThrough(new CompressionStream('gzip'))
		).arrayBuffer();
		const checksum = await sha256(compressed);
		const key = `bars/${instrument.provider}/${instrument.id}/${year}/${revision}.json.gz`;
		const stored = await bucket.put(key, compressed, {
			sha256: checksum,
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' }
		});
		if (!stored) {
			const existing = await bucket.get(key);
			if (!existing || (await sha256(await existing.arrayBuffer())) !== checksum) {
				throw new Error('History revision contents have changed');
			}
		}
		manifests.push({
			instrument_id: instrument.id,
			year,
			revision,
			object_key: key,
			sha256: checksum
		});
	}
	return manifests;
}

export async function readHistory(bucket: HistoryBucket, manifests: Manifest[]): Promise<Bar[]> {
	const bars: Bar[] = [];
	for (const manifest of manifests) {
		const object = await bucket.get(manifest.object_key);
		if (!object) throw new Error('History object is missing');
		const data = await object.arrayBuffer();
		if ((await sha256(data)) !== manifest.sha256) throw new Error('History checksum mismatch');
		const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
		const yearBars = (await new Response(stream).json()) as Bar[];
		bars.push(...yearBars);
	}
	return bars;
}
