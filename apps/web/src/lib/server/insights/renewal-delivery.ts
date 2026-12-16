import type { RenewalBrief } from '../../insights/renewal.ts';

export type RenewalTopic = 'brief' | 'saved' | 'review';
export type DigestItem = { topic: RenewalTopic; key: string };

const topics: Record<RenewalTopic, { label: string; path: string }> = {
	brief: { label: '新しい市場の朝刊', path: '/today' },
	saved: { label: '気になる銘柄の新しい変化', path: '/saved?tab=unread' },
	review: { label: '期限を迎えた観察', path: '/review?tab=results' }
};

export function digestItems(brief: RenewalBrief): DigestItem[] {
	return [
		...brief.markets.map((market) => ({ topic: 'brief' as const, key: market.snapshotId })),
		...brief.saved.map((event) => ({ topic: 'saved' as const, key: event.id })),
		...brief.ready.map((result) => ({
			topic: 'review' as const,
			key: result.id + ':' + result.horizon
		}))
	];
}

export function previewRenewalDigest(items: DigestItem[], origin?: URL) {
	return (Object.entries(topics) as [RenewalTopic, { label: string; path: string }][]).flatMap(
		([topic, entry]) => {
			const count = new Set(items.filter((item) => item.topic === topic).map((item) => item.key))
				.size;
			return count
				? [
						{
							topic,
							count,
							text: `${entry.label} ${count}件`,
							link: origin ? new URL(entry.path, origin).href : entry.path
						}
					]
				: [];
		}
	);
}

export async function deliverRenewalDigest(
	db: D1Database,
	input: {
		owner: string;
		endpoint: string;
		slot: string;
		origin: URL;
		items: DigestItem[];
		allowed: () => Promise<boolean>;
		send: (body: ReturnType<typeof previewRenewalDigest>) => Promise<void>;
		enabled?: boolean;
		now?: number;
	}
) {
	if (input.enabled !== true || !(await input.allowed())) return 'disabled';
	if (input.origin.protocol !== 'https:' || input.items.length > 100)
		throw new TypeError('Invalid digest');
	const now = input.now ?? Date.now();
	const unique = new Map(input.items.map((item) => [item.topic + ':' + item.key, item]));
	if (!unique.size) return 'empty';
	const reserved = await db.batch<{ topic: RenewalTopic; item_key: string }>(
		[...unique.values()].map((item) =>
			db
				.prepare(
					`
		INSERT INTO renewal_delivery_items(owner_key,endpoint,topic,item_key,slot,status,created_at,updated_at)
		VALUES(?,?,?,?,?,'started',?,?) ON CONFLICT DO NOTHING RETURNING topic,item_key
	`
				)
				.bind(input.owner, input.endpoint, item.topic, item.key, input.slot, now, now)
		)
	);
	const selected = reserved.flatMap((result) =>
		result.results.map((item) => ({
			topic: item.topic,
			key: String(item.item_key)
		}))
	);
	if (!selected.length) return 'empty';
	if (!(await input.allowed())) {
		await db.batch(
			selected.map((item) =>
				db
					.prepare(
						`
			DELETE FROM renewal_delivery_items WHERE owner_key=? AND endpoint=? AND topic=? AND item_key=? AND slot=? AND status='started'
		`
					)
					.bind(input.owner, input.endpoint, item.topic, item.key, input.slot)
			)
		);
		return 'disabled';
	}
	const status = await input.send(previewRenewalDigest(selected, input.origin)).then(
		() => 'sent' as const,
		() => 'uncertain' as const
	);
	await db.batch(
		selected.map((item) =>
			db
				.prepare(
					`
		UPDATE renewal_delivery_items SET status=?,updated_at=? WHERE owner_key=? AND endpoint=?
			AND topic=? AND item_key=? AND slot=? AND status='started'
	`
				)
				.bind(status, Date.now(), input.owner, input.endpoint, item.topic, item.key, input.slot)
		)
	);
	return status;
}
