export type AnalysisBucket = Pick<R2Bucket, 'get' | 'head' | 'put' | 'delete' | 'list'>;

export const ANALYSIS_PREFIX = 'analysis-v03/';

export class AnalysisArtifactIntegrityError extends Error {}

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

function artifactHash(key: string) {
	if (!key.startsWith(ANALYSIS_PREFIX))
		throw new AnalysisArtifactIntegrityError('Invalid analysis artifact key');
	const expected = /\/([0-9a-f]{64})\.json\.gz$/.exec(key)?.[1];
	if (!expected) throw new AnalysisArtifactIntegrityError('Invalid analysis artifact hash');
	return expected;
}

async function verifyArtifact<T>(bytes: Uint8Array<ArrayBuffer>, expected: string): Promise<T> {
	if ((await sha256(bytes)) !== expected)
		throw new AnalysisArtifactIntegrityError('Analysis artifact is corrupted');
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T;
	} catch (cause) {
		throw new AnalysisArtifactIntegrityError('Invalid analysis artifact envelope', { cause });
	}
}

export async function readArtifact<T>(bucket: AnalysisBucket, key: string): Promise<T> {
	const expected = artifactHash(key);
	const object = await bucket.get(key);
	if (!object) throw new AnalysisArtifactIntegrityError('Analysis artifact not found');
	const stream = object.body.pipeThrough(new DecompressionStream('gzip'));
	return verifyArtifact(new Uint8Array(await new Response(stream).arrayBuffer()), expected);
}

export async function readBufferedArtifact<T>(
	bucket: { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> },
	key: string
): Promise<T> {
	const expected = artifactHash(key);
	const object = await bucket.get(key);
	if (!object) throw new AnalysisArtifactIntegrityError('Analysis artifact not found');
	const compressed = await object.arrayBuffer();
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
		bytes = new Uint8Array(await new Response(stream).arrayBuffer());
	} catch (cause) {
		throw new AnalysisArtifactIntegrityError('Invalid compressed analysis artifact', { cause });
	}
	return verifyArtifact(bytes, expected);
}
