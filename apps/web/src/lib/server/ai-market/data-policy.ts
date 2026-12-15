export const llmProviders = ['openai', 'anthropic', 'openrouter'] as const;
export type LlmProvider = (typeof llmProviders)[number];
type DataCapability = {
	dataset: string;
	provider: string;
	endpoint: string;
	entitlement: 'available' | 'unavailable' | 'unknown';
	external_llm_allowed: 'available' | 'unavailable' | 'unknown';
	reason: string;
	checked_at: string;
};

export function listDataCapabilities(db: D1Database) {
	return db
		.prepare('SELECT * FROM market_data_capabilities ORDER BY provider, dataset')
		.all<DataCapability>();
}

/** Require verified permission for every contributing dataset and the selected recipient. */
export async function maySendMarketData(
	db: D1Database,
	datasets: readonly string[],
	recipient: LlmProvider,
	upstreamProvider?: string | null
): Promise<boolean> {
	const required = [...new Set(datasets)];
	if (required.length === 0 || (recipient === 'openrouter' && !upstreamProvider)) return false;
	const matched = await db
		.prepare(
			`SELECT count(*) AS count FROM market_data_capabilities AS c
		 JOIN market_data_llm_permissions AS p ON p.dataset = c.dataset AND p.recipient = ? AND p.upstream_provider = ?
		 WHERE c.external_llm_allowed = 'available'
		   AND c.dataset IN (SELECT value FROM json_each(?))`
		)
		.bind(
			recipient,
			recipient === 'openrouter' ? (upstreamProvider ?? '') : '',
			JSON.stringify(required)
		)
		.first<number>('count');
	return matched === required.length;
}
