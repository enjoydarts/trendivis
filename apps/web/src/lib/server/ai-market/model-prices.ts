import { openRouterPriceCatalog } from './providers.ts';
import { usdToPico, type PriceRates } from './costs.ts';

export async function quoteOpenRouterModel(model: string, fetcher?: typeof fetch) {
	const rows = (await openRouterPriceCatalog(model, fetcher)).filter(
		(row) => row.structured && row.requestFee !== null && usdToPico(row.requestFee) === 0
	);
	if (!rows.length) throw new Error('model_price_unavailable');
	const max = (field: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'reasoning') => {
		let maximum: string | undefined;
		let amount = -1;
		for (const row of rows) {
			const rate = row[field];
			if (rate === null) continue;
			const price = usdToPico(rate);
			if (price === null) throw new Error('model_price_unavailable');
			if (price > amount) {
				maximum = rate;
				amount = price;
			}
		}
		return maximum;
	};
	const rates: PriceRates = {
		input: max('input')!,
		output: max('output')!,
		cacheRead: max('cacheRead'),
		routeCacheWrite: max('cacheWrite'),
		routeReasoning: max('reasoning')
	};
	return rates;
}

export function saveOpenRouterModelPrice(db: D1Database, model: string, rates: PriceRates) {
	return db
		.prepare(
			`INSERT INTO ai_price_versions (id,provider,model,verified_at,source_url,rates_json,upstream_provider)
		 SELECT ?1,'openrouter',?2,?3,?4,?5,'auto'
		 WHERE NOT EXISTS (
		   SELECT 1 FROM ai_price_versions WHERE id=(
		     SELECT id FROM ai_price_versions WHERE provider='openrouter' AND model=?2 AND upstream_provider='auto'
		     ORDER BY verified_at DESC,id DESC LIMIT 1
		   ) AND rates_json=?5 AND verified_at>=?6
		 )`
		)
		.bind(
			crypto.randomUUID(),
			model,
			new Date().toISOString(),
			`https://openrouter.ai/${model.split('/').map(encodeURIComponent).join('/')}`,
			JSON.stringify(rates),
			new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
		);
}
