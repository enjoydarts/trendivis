import { isProviderSession } from '@trendivis/providers';
import {
	canonicalMarketIndexCode,
	marketIndexPreparedShard,
	MarketIndexStore,
	type MarketIndexBar,
	type MarketIndexMonthArchive,
	type MarketIndexMonthVersion,
	type MarketIndexProvider,
	type MarketIndexSeries
} from './market-index-store.ts';

const prefix = 'market-index-prepared/v1';
const shards = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0'));

interface PreparedShard {
	version: 1;
	provider: MarketIndexProvider;
	month: string;
	captureCount: number;
	maxDate: string;
	entries: MarketIndexBar[];
}

interface PreparedMarker {
	version: 1;
	provider: MarketIndexProvider;
	month: string;
	captureCount: number;
	maxDate: string;
	rows: number;
}

type WriteResult = 'current' | 'newer' | 'written';

function validateProvider(provider: MarketIndexProvider) {
	if (provider !== 'eodhd' && provider !== 'jquants')
		throw new Error('Invalid market index provider');
}

function validateMonth(month: string) {
	if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid market index month');
}

function dateRange(through: string) {
	const end = new Date(`${through}T00:00:00.000Z`);
	const month = end.getUTCMonth();
	end.setUTCFullYear(end.getUTCFullYear() - 1);
	if (end.getUTCMonth() !== month) end.setUTCDate(0);
	return { start: end.toISOString().slice(0, 10), end: through };
}

function monthKeys(startDate: string, endDate: string): string[] {
	const cursor = new Date(`${startDate.slice(0, 7)}-01T00:00:00.000Z`);
	const end = new Date(`${endDate.slice(0, 7)}-01T00:00:00.000Z`);
	const result: string[] = [];
	while (cursor <= end) {
		result.push(cursor.toISOString().slice(0, 7));
		cursor.setUTCMonth(cursor.getUTCMonth() + 1);
	}
	return result;
}

function compareVersion(
	left: Pick<MarketIndexMonthVersion, 'captureCount' | 'maxDate'>,
	right: Pick<MarketIndexMonthVersion, 'captureCount' | 'maxDate'>
): number {
	if (left.captureCount !== right.captureCount) return left.captureCount - right.captureCount;
	return (left.maxDate ?? '').localeCompare(right.maxDate ?? '');
}

function validVersion(value: unknown): value is MarketIndexMonthVersion {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const version = value as Record<string, unknown>;
	return (
		Number.isSafeInteger(version.captureCount) &&
		(version.captureCount as number) > 0 &&
		typeof version.maxDate === 'string' &&
		isProviderSession(version.maxDate)
	);
}

function validPreparedEntry(
	value: unknown,
	provider: MarketIndexProvider,
	month: string,
	shard: string
): value is MarketIndexBar {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const row = value as Partial<MarketIndexBar>;
	if (
		typeof row.session !== 'string' ||
		!isProviderSession(row.session) ||
		row.session.slice(0, 7) !== month ||
		typeof row.availableAt !== 'string' ||
		!Number.isFinite(Date.parse(row.availableAt)) ||
		typeof row.code !== 'string' ||
		!Number.isFinite(row.close) ||
		[row.open, row.high, row.low].some(
			(value) => value !== null && (typeof value !== 'number' || !Number.isFinite(value))
		)
	)
		return false;
	try {
		return (
			canonicalMarketIndexCode(provider, row.code) === row.code &&
			marketIndexPreparedShard(provider, row.code) === shard
		);
	} catch {
		return false;
	}
}

function validShard(
	value: unknown,
	provider: MarketIndexProvider,
	month: string,
	shard: string
): value is PreparedShard {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const cache = value as Partial<PreparedShard>;
	return (
		cache.version === 1 &&
		cache.provider === provider &&
		cache.month === month &&
		validVersion(cache) &&
		cache.maxDate!.slice(0, 7) === month &&
		Array.isArray(cache.entries) &&
		cache.entries.every((entry) => validPreparedEntry(entry, provider, month, shard))
	);
}

function validMarker(
	value: unknown,
	provider: MarketIndexProvider,
	month: string
): value is PreparedMarker {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const marker = value as Partial<PreparedMarker>;
	return (
		marker.version === 1 &&
		marker.provider === provider &&
		marker.month === month &&
		validVersion(marker) &&
		marker.maxDate!.slice(0, 7) === month &&
		Number.isSafeInteger(marker.rows) &&
		(marker.rows as number) >= 0
	);
}

function versionOf(value: PreparedShard | PreparedMarker): MarketIndexMonthVersion {
	return { captureCount: value.captureCount, maxDate: value.maxDate };
}

function shardKey(provider: MarketIndexProvider, month: string, shard: string) {
	return `${prefix}/${provider}/${month}/${shard}.json`;
}

function markerKey(provider: MarketIndexProvider, month: string) {
	return `${prefix}/${provider}/${month}/_prepared.json`;
}

export class MarketIndexPreparedStore {
	private readonly db: D1Database;
	private readonly bucket: R2Bucket;

	constructor(db: D1Database, bucket: R2Bucket) {
		this.db = db;
		this.bucket = bucket;
	}

	/** Builds all 32 canonical-code shards from one pass over a month's source archives. */
	async prepareMonth(
		provider: MarketIndexProvider,
		month: string
	): Promise<{ status: 'prepared' | 'unchanged' | 'empty'; bars: number }> {
		validateProvider(provider);
		validateMonth(month);
		const source = new MarketIndexStore(this.db, this.bucket);
		for (let attempt = 0; attempt < 3; attempt++) {
			const current = await source.monthVersion(provider, month);
			if (!current.captureCount || !current.maxDate) return { status: 'empty', bars: 0 };
			const marker = await this.readMarker(provider, month);
			if (marker && compareVersion(versionOf(marker), current) >= 0)
				return { status: 'unchanged', bars: marker.rows };

			const archive = await source.readMonth(provider, month);
			const expectedRevision = `${current.captureCount}:${current.maxDate}`;
			if (archive.revision !== expectedRevision) continue;
			const entriesByCanonicalCode = new Map<string, MarketIndexMonthArchive>();
			for (const entry of archive.bars) {
				const code = canonicalMarketIndexCode(provider, entry.row.code);
				const identity = `${entry.date}:${code}`;
				const previous = entriesByCanonicalCode.get(identity);
				if (!previous || entry.row.code === code) entriesByCanonicalCode.set(identity, entry);
			}
			const byShard = new Map(shards.map((shard) => [shard, [] as MarketIndexBar[]]));
			for (const entry of entriesByCanonicalCode.values()) {
				const code = canonicalMarketIndexCode(provider, entry.row.code);
				const shard = marketIndexPreparedShard(provider, code);
				byShard.get(shard)!.push({
					session: entry.date,
					availableAt: entry.completedAt,
					...entry.row,
					code
				});
			}
			for (const entries of byShard.values()) {
				entries.sort(
					(left, right) =>
						left.session.localeCompare(right.session) || left.code.localeCompare(right.code)
				);
			}

			let newerShardFound = false;
			for (const shard of shards) {
				const result = await this.writeShard(provider, month, shard, {
					version: 1,
					provider,
					month,
					...current,
					maxDate: current.maxDate,
					entries: byShard.get(shard)!
				});
				if (result === 'newer') newerShardFound = true;
			}
			if (newerShardFound) continue;

			const latest = await source.monthVersion(provider, month);
			if (compareVersion(latest, current) !== 0) continue;
			const rows = archive.bars.length;
			const markerResult = await this.writeMarker(provider, month, {
				version: 1,
				provider,
				month,
				...current,
				maxDate: current.maxDate,
				rows
			});
			if (markerResult === 'newer') return { status: 'unchanged', bars: rows };
			return { status: 'prepared', bars: rows };
		}
		throw new Error('Market index month changed while preparing its archives');
	}

	/** Reads only prepared code shards; missing staged months are omitted without source scans. */
	async readSeries(
		provider: MarketIndexProvider,
		codeInput: string,
		through?: string
	): Promise<MarketIndexSeries | null> {
		validateProvider(provider);
		const code = canonicalMarketIndexCode(provider, codeInput);
		if (through !== undefined && !isProviderSession(through))
			throw new Error('Invalid market index date');
		let endDate = through;
		if (endDate === undefined) {
			const latest = await this.db
				.prepare(
					`SELECT date FROM market_index_captures
					WHERE provider=? AND status='complete' ORDER BY date DESC LIMIT 1`
				)
				.bind(provider)
				.first<{ date: string }>();
			if (!latest || !isProviderSession(latest.date)) return null;
			endDate = latest.date;
		}
		const { start: startDate } = dateRange(endDate);
		const shard = marketIndexPreparedShard(provider, code);
		const entries: MarketIndexBar[] = [];
		const months = monthKeys(startDate, endDate);
		for (let offset = 0; offset < months.length; offset += 5) {
			const group = months.slice(offset, offset + 5);
			const prepared = await Promise.all(
				group.map(async (month) => {
					const object = await this.bucket.get(shardKey(provider, month, shard));
					if (!object) return [];
					let payload: unknown;
					try {
						payload = await object.json();
					} catch {
						return [];
					}
					return validShard(payload, provider, month, shard) ? payload.entries : [];
				})
			);
			entries.push(...prepared.flat());
		}

		const selectedBySession = new Map<string, MarketIndexBar>();
		for (const entry of entries) {
			if (entry.session < startDate || entry.session > endDate || entry.code !== code) continue;
			selectedBySession.set(entry.session, entry);
		}
		const selected = [...selectedBySession.values()].sort((left, right) =>
			left.session.localeCompare(right.session)
		);
		if (!selected.length) return null;
		return {
			bars: selected,
			lastObservedAt: selected.at(-1)!.availableAt
		};
	}

	private async readMarker(
		provider: MarketIndexProvider,
		month: string
	): Promise<PreparedMarker | null> {
		const object = await this.bucket.get(markerKey(provider, month));
		if (!object) return null;
		try {
			const value: unknown = await object.json();
			return validMarker(value, provider, month) ? value : null;
		} catch {
			return null;
		}
	}

	private async writeShard(
		provider: MarketIndexProvider,
		month: string,
		shard: string,
		value: PreparedShard
	): Promise<WriteResult> {
		const key = shardKey(provider, month, shard);
		const target = versionOf(value);
		for (let attempt = 0; attempt < 4; attempt++) {
			const existing = await this.bucket.get(key);
			if (existing) {
				let payload: unknown;
				try {
					payload = await existing.json();
				} catch {
					payload = null;
				}
				if (validShard(payload, provider, month, shard)) {
					const order = compareVersion(versionOf(payload), target);
					if (order === 0) return 'current';
					if (order > 0) return 'newer';
				}
			}
			const result = await this.bucket.put(key, JSON.stringify(value), {
				onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
				httpMetadata: { contentType: 'application/json' }
			});
			if (result) return 'written';
		}
		throw new Error(`Could not publish prepared market index shard ${key}`);
	}

	private async writeMarker(
		provider: MarketIndexProvider,
		month: string,
		value: PreparedMarker
	): Promise<WriteResult> {
		const key = markerKey(provider, month);
		const target = versionOf(value);
		for (let attempt = 0; attempt < 4; attempt++) {
			const existing = await this.bucket.get(key);
			if (existing) {
				let payload: unknown;
				try {
					payload = await existing.json();
				} catch {
					payload = null;
				}
				if (validMarker(payload, provider, month)) {
					const order = compareVersion(versionOf(payload), target);
					if (order === 0) return 'current';
					if (order > 0) return 'newer';
				}
			}
			const result = await this.bucket.put(key, JSON.stringify(value), {
				onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
				httpMetadata: { contentType: 'application/json' }
			});
			if (result) return 'written';
		}
		throw new Error(`Could not publish prepared market index marker ${key}`);
	}
}
