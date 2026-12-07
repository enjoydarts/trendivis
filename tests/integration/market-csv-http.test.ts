import assert from 'node:assert/strict';
import test from 'node:test';
import { isPrivateCsvOwnerPath, privateCsvPageTarget } from '../../apps/web/src/lib/server/auth.ts';
import {
	readCsvCommitUpload,
	readCsvPreviewUpload
} from '../../apps/web/src/lib/server/market-csv-upload.ts';

const origin = 'https://trendivis.example.test';
const csv = 'symbol,date,open,high,low,close\nFAKE,2026-11-25,10,12,9,11\n';
const fileLimit = 1024 * 1024;
const envelopeLimit = fileLimit + 16 * 1024;

function upload(form: FormData) {
	return new Request(`${origin}/api/v1/market-csv/preview`, { method: 'POST', body: form });
}

function csvFile(form: FormData, body: BlobPart = csv) {
	form.set('file', new Blob([body], { type: 'text/csv' }), 'private-name.csv');
}

test('CSV preview accepts one original file and only declared metadata', async () => {
	const form = new FormData();
	csvFile(form);
	form.set('market', 'US');
	form.set('mic', 'XNAS');
	form.set('asset', 'stock');
	form.set('basis', 'raw');
	const preview = await readCsvPreviewUpload(upload(form));
	assert.equal(new TextDecoder().decode(preview.bytes), csv);
	assert.deepEqual(preview.metadata, { market: 'US', mic: 'XNAS', asset: 'stock', basis: 'raw' });
	form.append('market', 'JP');
	await assert.rejects(readCsvPreviewUpload(upload(form)), { code: 'invalid_upload' });
	form.delete('market');
	form.set('revisionId', 'unsupported');
	await assert.rejects(readCsvPreviewUpload(upload(form)), { code: 'invalid_upload' });
});

test('CSV commit requires explicit storage confirmation and accepts a separate correction choice', async () => {
	const form = new FormData();
	csvFile(form);
	form.set('previewId', 'fa598520-03ed-4c47-a14b-cba9b9051437');
	await assert.rejects(readCsvCommitUpload(upload(form)), {
		code: 'storage_confirmation_required'
	});
	form.set('confirmStorage', 'true');
	assert.equal((await readCsvCommitUpload(upload(form))).allowCorrections, false);
	form.set('allowCorrections', 'true');
	assert.equal((await readCsvCommitUpload(upload(form))).allowCorrections, true);
	form.set('allowCorrections', 'yes');
	await assert.rejects(readCsvCommitUpload(upload(form)), { code: 'invalid_upload' });
});

test('CSV upload accepts a file at the byte cap and clamps its enclosing request', async () => {
	const form = new FormData();
	csvFile(form, new Uint8Array(fileLimit));
	assert.equal((await readCsvPreviewUpload(upload(form))).bytes.byteLength, fileLimit);
	csvFile(form, new Uint8Array(fileLimit + 1));
	await assert.rejects(readCsvPreviewUpload(upload(form)), { status: 413, code: 'file_too_large' });
	const request = upload(form);
	request.headers.set('content-length', String(envelopeLimit + 1));
	await assert.rejects(readCsvPreviewUpload(request), { status: 413, code: 'request_too_large' });
	assert.equal(request.bodyUsed, false);
});

test('CSV uploads cancel the stream at the byte cap even with absent or understated length', async () => {
	for (const declared of [undefined, '1']) {
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (pulls > 1) return controller.error(new Error('Read beyond the cap'));
					controller.enqueue(new Uint8Array(envelopeLimit + 1));
				},
				cancel() {
					cancelled = true;
				}
			},
			{ highWaterMark: 0 }
		);
		const headers: Record<string, string> = {
			'content-type': 'multipart/form-data; boundary=test'
		};
		if (declared) headers['content-length'] = declared;
		const request = new Request(`${origin}/api/v1/market-csv/preview`, {
			method: 'POST',
			body,
			headers,
			duplex: 'half'
		} as RequestInit);
		await assert.rejects(readCsvPreviewUpload(request), { status: 413, code: 'request_too_large' });
		assert.equal(pulls, 1);
		assert.equal(cancelled, true);
	}
});

test('CSV owner route gate exempts only authenticated CSV paths from the fixture restriction', () => {
	const chart = `/market-data/csv/csv%3A${'a'.repeat(64)}%3AFAKE`;
	for (const path of ['/market-data/csv', chart, '/market-data?source=csv&q=FAKE']) {
		assert.equal(isPrivateCsvOwnerPath('GET', new URL(path, origin)), true);
		assert.equal(privateCsvPageTarget(path), path);
	}
	for (const path of [
		'/market-data',
		'/market-data/csv/bad%2Fid',
		'//outside.test/market-data/csv'
	]) {
		assert.equal(privateCsvPageTarget(path), null);
	}
	assert.equal(
		isPrivateCsvOwnerPath('POST', new URL('/market-data?/repair&source=csv', origin)),
		false
	);
	for (const action of ['preview', 'commit']) {
		const path = `/api/v1/market-csv/${action}`;
		assert.equal(isPrivateCsvOwnerPath('POST', new URL(path, origin)), true);
		assert.equal(privateCsvPageTarget(path), null);
	}
});
