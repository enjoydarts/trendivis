export const llmProviders = ['openai', 'anthropic', 'openrouter'] as const;
export type LlmProvider = (typeof llmProviders)[number];
const openRouterOwnerDatasets = JSON.stringify(['jp-equity', 'us-equity', 'jp-index', 'us-index']);
export async function isOpenRouterMarketDataEnabled(db: D1Database): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT COALESCE(
			(SELECT enabled FROM ai_market_data_sharing WHERE id = 'owner'),
			CASE WHEN EXISTS (
				SELECT 1 FROM market_data_llm_permissions p
				JOIN market_data_capabilities c ON c.dataset = p.dataset
				WHERE p.recipient = 'openrouter' AND p.upstream_provider = 'auto'
				AND p.dataset IN (SELECT value FROM json_each(?))
				AND c.external_llm_allowed = 'available'
			) THEN 1 ELSE 0 END
		) AS enabled`
		)
		.bind(openRouterOwnerDatasets)
		.first<{ enabled: number }>();
	return row?.enabled === 1;
}

/** Persist the private owner's choice without changing provider capability or license records. */
export async function setOpenRouterMarketDataEnabled(db: D1Database, enabled: boolean) {
	await db
		.prepare(
			`INSERT INTO ai_market_data_sharing (id, enabled, updated_at)
			VALUES ('owner', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
			ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`
		)
		.bind(enabled ? 1 : 0)
		.run();
}

/** Check the owner preference for automatic routing and the permissions covering every input. */
export async function maySendMarketData(
	db: D1Database,
	datasets: readonly string[],
	recipient: LlmProvider,
	upstreamProvider?: string | null
): Promise<boolean> {
	const required = [...new Set(datasets)];
	if (required.length === 0 || (recipient === 'openrouter' && !upstreamProvider)) return false;
	if (recipient === 'openrouter' && upstreamProvider === 'auto') {
		const matched = await db
			.prepare(
				`WITH preference AS (
				SELECT enabled FROM ai_market_data_sharing WHERE id = 'owner'
			), required(dataset) AS (
				SELECT value FROM json_each(?)
			)
			SELECT count(*) AS count FROM required r
			JOIN market_data_capabilities c ON c.dataset = r.dataset
			WHERE (
				COALESCE((SELECT enabled FROM preference), -1) = 1
				AND c.external_llm_allowed != 'unavailable'
				AND r.dataset IN (SELECT value FROM json_each(?))
			) OR (
				NOT EXISTS (SELECT 1 FROM preference)
				AND c.external_llm_allowed = 'available'
				AND EXISTS (SELECT 1 FROM market_data_llm_permissions p
					WHERE p.dataset = r.dataset AND p.recipient = ? AND p.upstream_provider = ?)
			)`
			)
			.bind(JSON.stringify(required), openRouterOwnerDatasets, recipient, upstreamProvider)
			.first<number>('count');
		return matched === required.length;
	}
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
