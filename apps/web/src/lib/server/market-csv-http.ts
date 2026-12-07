import { json, type RequestEvent } from '@sveltejs/kit';
import { CsvPriceParseError, parseOwnerCsvMetadata } from '@trendivis/providers';
import { apiError } from './api.ts';
import { MarketCsvImportError, MarketCsvImportStore } from './market-csv-import-store.ts';
import { CsvUploadError, readCsvCommitUpload, readCsvPreviewUpload } from './market-csv-upload.ts';

export async function postMarketCsv(
	action: 'preview' | 'commit',
	{ locals, request, url, platform }: Pick<RequestEvent, 'locals' | 'request' | 'url' | 'platform'>
) {
	const { authOrigin, passkeySession } = locals;
	if (!authOrigin || !passkeySession)
		return apiError(401, 'authentication_required', 'Sign in to continue');
	if (url.origin !== authOrigin.origin || request.headers.get('origin') !== authOrigin.origin)
		return apiError(403, 'invalid_origin', 'Request origin does not match');
	const env = platform?.env;
	if (!env?.DB || !env.HISTORY)
		return apiError(503, 'storage_unavailable', 'CSV data storage is unavailable');
	const store = new MarketCsvImportStore(env.DB, env.HISTORY);
	try {
		if (action === 'preview') {
			const { metadata, bytes } = await readCsvPreviewUpload(request);
			return json(await store.preview(bytes, parseOwnerCsvMetadata(metadata)));
		}
		const { previewId, bytes, allowCorrections } = await readCsvCommitUpload(request);
		return json(await store.commit(previewId, bytes, allowCorrections));
	} catch (error) {
		if (error instanceof CsvPriceParseError) {
			return json(
				{
					error: {
						code: error.code,
						message: 'Check the CSV file and upload settings',
						requestId: crypto.randomUUID(),
						issues: error.issues
					}
				},
				{ status: error.status }
			);
		}
		if (error instanceof CsvUploadError || error instanceof MarketCsvImportError)
			return apiError(error.status, error.code, error.message);
		console.error(JSON.stringify({ event: 'market_csv_request_failed', action }));
		return apiError(503, 'storage_unavailable', 'CSV data storage is unavailable');
	}
}
