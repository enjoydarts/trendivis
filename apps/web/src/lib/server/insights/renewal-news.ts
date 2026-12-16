export interface RelatedNewsEntity {
	market: 'JP' | 'US';
	instrumentId: string;
}
export interface RelatedNewsItem {
	id: string;
	title: string;
	url: string;
	source: string;
	publishedAt: string;
	observedAt: string;
	importedAt: string;
	entities: RelatedNewsEntity[];
	summary: string | null;
}
export interface RelatedNewsProvider {
	search(input: {
		market: string;
		instrumentId: string;
		from: string;
		to: string;
	}): Promise<RelatedNewsItem[]>;
}

export const disabledNewsProvider: RelatedNewsProvider = {
	async search() {
		return [];
	}
};
export function fixtureNewsProvider(items: RelatedNewsItem[]): RelatedNewsProvider {
	return {
		async search({ market, instrumentId, from, to }) {
			return items
				.filter(
					(item) =>
						item.entities.some((e) => e.market === market && e.instrumentId === instrumentId) &&
						item.publishedAt >= from &&
						item.publishedAt <= to
				)
				.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.id.localeCompare(b.id))
				.slice(0, 3);
		}
	};
}

export function previewNewsImport(json: string, now = new Date()) {
	if (new TextEncoder().encode(json).byteLength > 1024 * 1024) throw new Error('file_too_large');
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		throw new Error('invalid_json');
	}
	if (!Array.isArray(parsed)) throw new Error('expected_array');
	if (parsed.length > 500) throw new Error('too_many_rows');
	const rows: Array<{ index: number; item: RelatedNewsItem }> = [];
	const errors: Array<{ index: number; reason: string }> = [];
	parsed.forEach((row, index) => {
		try {
			rows.push({ index, item: validateNewsItem(row, now) });
		} catch (error) {
			errors.push({ index, reason: error instanceof Error ? error.message : 'invalid_row' });
		}
	});
	return { rows, errors };
}

function validateNewsItem(value: unknown, now: Date): RelatedNewsItem {
	if (!value || typeof value !== 'object') throw new Error('invalid_object');
	const v = value as Record<string, unknown>;
	for (const key of ['id', 'title', 'url', 'source', 'publishedAt', 'observedAt'])
		if (typeof v[key] !== 'string' || !(v[key] as string).trim()) throw new Error('invalid_' + key);
	if (
		(v.id as string).length > 200 ||
		(v.title as string).length > 1000 ||
		(v.source as string).length > 200 ||
		(typeof v.summary === 'string' && v.summary.length > 4000)
	)
		throw new Error('field_too_long');
	let url: URL;
	try {
		url = new URL(v.url as string);
	} catch {
		throw new Error('invalid_url');
	}
	if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_url');
	for (const key of ['publishedAt', 'observedAt'])
		if (
			typeof v[key] !== 'string' ||
			!/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(v[key] as string) ||
			!Number.isFinite(Date.parse(v[key] as string))
		)
			throw new Error('invalid_timestamp');
	if (Date.parse(v.publishedAt as string) > Date.parse(v.observedAt as string))
		throw new Error('publication_after_observation');
	if (Date.parse(v.observedAt as string) > now.getTime() + 300000)
		throw new Error('observed_in_future');
	if (
		!Array.isArray(v.entities) ||
		!v.entities.length ||
		v.entities.length > 20 ||
		v.entities.some(
			(e) =>
				!e ||
				typeof e !== 'object' ||
				!['JP', 'US'].includes(e.market) ||
				typeof e.instrumentId !== 'string' ||
				!/^[-a-zA-Z0-9:_./]{1,180}$/.test(e.instrumentId)
		)
	)
		throw new Error('invalid_entities');
	if (v.summary !== null && v.summary !== undefined && typeof v.summary !== 'string')
		throw new Error('invalid_summary');
	return {
		id: v.id as string,
		title: v.title as string,
		url: url.toString(),
		source: v.source as string,
		publishedAt: new Date(v.publishedAt as string).toISOString(),
		observedAt: new Date(v.observedAt as string).toISOString(),
		importedAt: now.toISOString(),
		entities: v.entities as RelatedNewsEntity[],
		summary: (v.summary as string | null | undefined) ?? null
	};
}

export function selectRelatedNews(
	items: RelatedNewsItem[],
	input: { market: string; instrumentId: string; closeAt: string; now?: Date }
) {
	const now = input.now ?? new Date(),
		close = Date.parse(input.closeAt),
		start = close - 72 * 60 * 60 * 1000;
	const unique = new Map<string, RelatedNewsItem>();
	for (const item of items) {
		if (
			!item.entities.some((e) => e.market === input.market && e.instrumentId === input.instrumentId)
		)
			continue;
		if (
			Date.parse(item.publishedAt) < start ||
			Date.parse(item.publishedAt) > Math.min(now.getTime(), close + 72 * 3_600_000)
		)
			continue;
		const key = canonicalUrl(item.url);
		const current = unique.get(key);
		if (!current || item.publishedAt < current.publishedAt) unique.set(key, item);
	}
	return [...unique.values()]
		.map((item) => ({
			...item,
			afterClose: Date.parse(item.publishedAt) > close,
			availableAtDecision:
				Date.parse(item.publishedAt) <= close &&
				Date.parse(item.observedAt) <= close &&
				(!item.importedAt || Date.parse(item.importedAt) <= close)
		}))
		.sort(
			(a, b) =>
				Number(a.afterClose) - Number(b.afterClose) ||
				b.publishedAt.localeCompare(a.publishedAt) ||
				a.id.localeCompare(b.id)
		)
		.slice(0, 3);
}

export function storeImportedNews(db: D1Database, owner: string, rows: RelatedNewsItem[]) {
	const statements: D1PreparedStatement[] = [];
	for (let index = 0; index < rows.length; index += 10) {
		const articles = rows.slice(index, index + 10).map((article) => ({
			...article,
			canonicalUrl: canonicalUrl(article.url)
		}));
		statements.push(
			db
				.prepare(
					`
			INSERT INTO renewal_news(owner_key,source_id,canonical_url_hash,market,instrument_id,title,url,source,
				published_at,observed_at,imported_at,summary)
			SELECT ?1,article.value->>'$.id',article.value->>'$.canonicalUrl',entity.value->>'$.market',
				entity.value->>'$.instrumentId',article.value->>'$.title',article.value->>'$.url',article.value->>'$.source',
				article.value->>'$.publishedAt',article.value->>'$.observedAt',article.value->>'$.importedAt',article.value->>'$.summary'
			FROM json_each(?2) article, json_each(article.value,'$.entities') entity WHERE 1
			ON CONFLICT(owner_key,source_id,market,instrument_id) DO UPDATE
				SET title=excluded.title,url=excluded.url,source=excluded.source,published_at=excluded.published_at,
				observed_at=excluded.observed_at,imported_at=excluded.imported_at,summary=excluded.summary,
				canonical_url_hash=excluded.canonical_url_hash
			WHERE renewal_news.title IS NOT excluded.title OR renewal_news.url IS NOT excluded.url
			   OR renewal_news.published_at IS NOT excluded.published_at OR renewal_news.summary IS NOT excluded.summary
		`
				)
				.bind(owner, JSON.stringify(articles))
		);
	}
	return statements.length ? db.batch(statements) : Promise.resolve([]);
}

function canonicalUrl(value: string) {
	const url = new URL(value);
	url.hash = '';
	url.pathname = url.pathname.replace(/\/$/, '');
	return url.href;
}

export async function readRelatedNews(
	db: D1Database,
	owner: string,
	input: { market: 'JP' | 'US'; instrumentId: string; closeAt: string; now?: Date }
) {
	const { results } = await db
		.prepare(
			`SELECT source_id id,title,url,source,published_at publishedAt,observed_at observedAt,imported_at importedAt,summary FROM renewal_news WHERE owner_key=? AND market=? AND instrument_id=? AND published_at>=? AND published_at<=?`
		)
		.bind(
			owner,
			input.market,
			input.instrumentId,
			new Date(Date.parse(input.closeAt) - 72 * 3600000).toISOString(),
			new Date(
				Math.min((input.now ?? new Date()).getTime(), Date.parse(input.closeAt) + 72 * 3_600_000)
			).toISOString()
		)
		.all<Omit<RelatedNewsItem, 'entities'>>();
	return selectRelatedNews(
		results.map((item) => ({
			...item,
			entities: [{ market: input.market, instrumentId: input.instrumentId }]
		})),
		input
	);
}
