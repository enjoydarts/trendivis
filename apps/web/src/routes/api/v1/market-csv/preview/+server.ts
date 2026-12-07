import { postMarketCsv } from '$lib/server/market-csv-http.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = (event) => postMarketCsv('preview', event);
