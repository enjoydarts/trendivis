export type AnalysisBucket = Pick<R2Bucket, 'get' | 'head' | 'put' | 'delete' | 'list'>;

export const ANALYSIS_PREFIX = 'analysis-v03/';

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const value = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function writeArtifact(bucket: AnalysisBucket, prefix: string, value: unknown) {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	const hash = await sha256(bytes);
	const key = `${ANALYSIS_PREFIX}${prefix}/${hash}.json.gz`;
	const encoded = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
	await bucket.put(key, await new Response(encoded).arrayBuffer(), {
		onlyIf: { etagDoesNotMatch: '*' },
		httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' }
	});
	return { key, hash, bytes: bytes.byteLength };
}

export async function readArtifact<T>(bucket: AnalysisBucket, key: string): Promise<T> {
	if (!key.startsWith(ANALYSIS_PREFIX)) throw new Error('Invalid analysis artifact key');
	const expected = /\/([0-9a-f]{64})\.json\.gz$/.exec(key)?.[1];
	if (!expected) throw new Error('Invalid analysis artifact hash');
	const object = await bucket.get(key);
	if (!object) throw new Error('Analysis artifact not found');
	const stream = object.body.pipeThrough(new DecompressionStream('gzip'));
	const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
	if ((await sha256(bytes)) !== expected) throw new Error('Analysis artifact is corrupted');
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
