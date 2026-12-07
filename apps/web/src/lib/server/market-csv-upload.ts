import { CSV_PRICE_LIMITS } from '@trendivis/providers';

const maxRequestBytes = CSV_PRICE_LIMITS.fileBytes + 16 * 1024;
const previewFields = ['market', 'mic', 'asset', 'basis', 'adjustedCloseBasis', 'volumeBasis'];
const commitFields = ['previewId', 'confirmStorage', 'allowCorrections'];

export class CsvUploadError extends Error {
	readonly status: 400 | 413 | 415;
	readonly code: string;

	constructor(status: CsvUploadError['status'], code: string, message: string) {
		super(message);
		this.name = 'CsvUploadError';
		this.status = status;
		this.code = code;
	}
}

function invalidUpload() {
	return new CsvUploadError(400, 'invalid_upload', 'Provide one CSV file and the specified fields');
}

function uploadTooLarge() {
	return new CsvUploadError(413, 'request_too_large', 'The CSV upload exceeds the request limit');
}

async function readCsvForm(request: Request, allowed: string[]) {
	const contentType = request.headers.get('content-type');
	if (!request.body || contentType?.split(';')[0].trim().toLowerCase() !== 'multipart/form-data') {
		throw new CsvUploadError(415, 'unsupported_content_type', 'Use a multipart CSV upload');
	}
	if (Number(request.headers.get('content-length')) > maxRequestBytes) throw uploadTooLarge();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxRequestBytes) {
				await reader.cancel().catch(() => undefined);
				throw uploadTooLarge();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bounded = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bounded.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const form = await new Response(bounded, {
		headers: { 'content-type': contentType }
	})
		.formData()
		.catch(() => null);
	if (!form) throw invalidUpload();
	let file: File | undefined;
	const fields: Record<string, string> = {};
	for (const [name, value] of form) {
		if (name === 'file' && !file && value instanceof File) {
			file = value;
		} else if (
			allowed.includes(name) &&
			!Object.hasOwn(fields, name) &&
			typeof value === 'string' &&
			value.length <= 128
		) {
			fields[name] = value;
		} else {
			throw invalidUpload();
		}
	}
	if (!file) throw invalidUpload();
	if (file.size > CSV_PRICE_LIMITS.fileBytes) {
		throw new CsvUploadError(413, 'file_too_large', 'Use a CSV file of 1 MiB or less');
	}
	return { fields, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export async function readCsvPreviewUpload(request: Request) {
	const { fields: metadata, bytes } = await readCsvForm(request, previewFields);
	return { metadata, bytes };
}

export async function readCsvCommitUpload(request: Request) {
	const { fields, bytes } = await readCsvForm(request, commitFields);
	const { previewId, confirmStorage, allowCorrections } = fields;
	if (
		!previewId ||
		(allowCorrections !== undefined && !['true', 'false'].includes(allowCorrections))
	)
		throw invalidUpload();
	if (confirmStorage !== 'true') {
		throw new CsvUploadError(
			400,
			'storage_confirmation_required',
			'Confirm storage of the CSV data'
		);
	}
	return { previewId, bytes, allowCorrections: allowCorrections === 'true' };
}
