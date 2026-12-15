/** Keep compressed archives identifiable without relying on HTTP decompression. */
export async function compressUsCapture(bytes: Uint8Array): Promise<ArrayBuffer> {
	const data = new Uint8Array(bytes);
	const body = new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'));
	return new Response(body).arrayBuffer();
}

export function isUsCaptureObjectKey(objectKey: string, session: string, symbol: string) {
	const prefix = `insights/us-universe/${session}/${encodeURIComponent(symbol)}/`;
	return (
		objectKey.startsWith(prefix) && (objectKey.endsWith('.json') || objectKey.endsWith('.json.gz'))
	);
}

export function readUsCaptureJson(object: R2ObjectBody, objectKey: string): Promise<unknown> {
	if (!objectKey.endsWith('.json.gz')) return object.json();
	return new Response(object.body.pipeThrough(new DecompressionStream('gzip'))).json();
}
