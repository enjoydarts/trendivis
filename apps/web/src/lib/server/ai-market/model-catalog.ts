import { listModels, openRouterModelId } from './providers.ts';

const freshnessMs = 6 * 60 * 60 * 1000;
const refreshes = new WeakMap<D1Database, Promise<number>>();

async function replaceCatalog(db: D1Database, fetcher?: typeof fetch) {
	const models = new Map<string, { id: string; name: string; capabilities: string }>();
	let cursor: string | null = null;
	for (let page = 0; ; page++) {
		const result = await listModels({ provider: 'openrouter', cursor, timeoutMs: 8000 }, fetcher);
		for (const model of result.models) {
			const raw = model.raw as {
				supported_parameters?: unknown;
				architecture?: { output_modalities?: unknown };
			};
			if (
				!openRouterModelId.test(model.id) ||
				!Array.isArray(raw.supported_parameters) ||
				!raw.supported_parameters.includes('structured_outputs') ||
				!Array.isArray(raw.architecture?.output_modalities) ||
				!raw.architecture.output_modalities.includes('text')
			)
				continue;
			models.set(model.id, {
				id: model.id,
				name: model.displayName.slice(0, 250),
				capabilities: JSON.stringify({
					structuredOutput: true,
					contextLimit: model.contextLimit,
					maxOutput: model.maxOutput
				})
			});
		}
		cursor = result.nextCursor;
		if (!cursor) break;
		if (page >= 19) throw new Error('OpenRouter model catalog exceeds the supported page count');
	}
	if (!models.size) throw new Error('OpenRouter returned no eligible models');
	const now = new Date().toISOString();
	await db.batch([
		db.prepare("INSERT OR IGNORE INTO ai_connections(provider, enabled) VALUES ('openrouter',0)"),
		db.prepare("UPDATE ai_models SET available=0 WHERE provider='openrouter'"),
		db
			.prepare(
				`INSERT INTO ai_models(provider,model,display_name,capabilities_json,available,synced_at)
			 SELECT 'openrouter',json_extract(value,'$.id'),json_extract(value,'$.name'),
			   json_extract(value,'$.capabilities'),1,?2 FROM json_each(?1) WHERE 1
			 ON CONFLICT(provider,model) DO UPDATE SET display_name=excluded.display_name,
			   capabilities_json=excluded.capabilities_json,available=1,synced_at=excluded.synced_at`
			)
			.bind(JSON.stringify([...models.values()]), now),
		db.prepare("UPDATE ai_connections SET synced_at=? WHERE provider='openrouter'").bind(now)
	]);
	return models.size;
}

export function syncOpenRouterModels(db: D1Database, fetcher?: typeof fetch) {
	const existing = refreshes.get(db);
	if (existing) return existing;
	const job = replaceCatalog(db, fetcher).finally(() => refreshes.delete(db));
	refreshes.set(db, job);
	return job;
}

export async function searchOpenRouterModels(
	db: D1Database,
	{ query, limit, offset }: { query: string; limit: number; offset: number },
	fetcher?: typeof fetch
) {
	const cached = await db
		.prepare(
			`SELECT synced_at FROM ai_models WHERE provider='openrouter' AND available=1
		 AND json_extract(capabilities_json,'$.structuredOutput')=1 ORDER BY synced_at DESC LIMIT 1`
		)
		.first<string>('synced_at');
	if (!cached || Date.now() - Date.parse(cached) > freshnessMs) {
		try {
			await syncOpenRouterModels(db, fetcher);
		} catch (cause) {
			if (!cached) throw cause;
		}
	}
	const search = query.trim().toLowerCase();
	const words = search.split(/\s+/).filter(Boolean).slice(0, 8);
	const { results } = await db
		.prepare(
			`SELECT model AS id,display_name AS displayName,count(*) OVER() AS total
		 FROM ai_models m WHERE provider='openrouter' AND available=1
		   AND json_extract(capabilities_json,'$.structuredOutput')=1
		   AND NOT EXISTS (SELECT 1 FROM json_each(?1)
		     WHERE instr(lower(m.model),value)=0 AND instr(lower(m.display_name),value)=0)
		 ORDER BY CASE WHEN lower(model)=?2 THEN 0 WHEN instr(lower(model),?2)=1 THEN 1
		   WHEN instr(lower(display_name),?2)=1 THEN 2 ELSE 3 END,
		   display_name COLLATE NOCASE, model
		 LIMIT ?3 OFFSET ?4`
		)
		.bind(JSON.stringify(words), search, limit, offset)
		.all<{ id: string; displayName: string; total: number }>();
	const total = results[0]?.total ?? 0;
	return {
		items: results.map(({ id, displayName }) => ({ id, displayName })),
		nextOffset: offset + results.length < total ? offset + results.length : null,
		total
	};
}
