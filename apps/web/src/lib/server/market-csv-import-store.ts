import type { Bar, Instrument, Market } from '@trendivis/contracts';
import {
	CSV_PRICE_LIMITS,
	CsvPriceParseError,
	isProviderSession,
	parseOwnerCsv,
	parseOwnerCsvMetadata,
	type OwnerCsvMetadata,
	type OwnerCsvMetadataInput
} from '@trendivis/providers';
import { sha256 } from './v03/artifacts.ts';

const artifactPrefix = 'market-data/csv/v1/';
const policyVersion = 1;
const dbNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const maxArtifactBytes = 1024 * 1024;
const maxHistoryDays = 366;
const maxHistoryArtifacts = 32;
const dayMs = 86_400_000;
const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^csv:[0-9a-f]{64}:[A-Z0-9][A-Z0-9._-]{0,23}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface CsvBucket {
	get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
	put(
		key: string,
		value: Uint8Array<ArrayBuffer>,
		options: {
			sha256: string;
			onlyIf: { etagDoesNotMatch: string };
			httpMetadata: { contentType: string };
		}
	): Promise<unknown>;
}

export class MarketCsvImportError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'MarketCsvImportError';
		this.status = status;
		this.code = code;
	}
}

type Counts = { new: number; unchanged: number; corrected: number };
type Classification = keyof Counts;
type Prices = Pick<Bar, 'session' | 'open' | 'high' | 'low' | 'close' | 'volume' | 'adjustedClose'>;
type ArtifactRow = Prices & { instrumentId: string };
type Pointer = [instrumentId: string, session: string, revision: string, offset: number];

type PreviewRow = {
	preview_id: string;
	dataset_id: string;
	policy_version: number;
	raw_sha256: string;
	normalized_sha256: string;
	metadata_json: string;
	generation: number;
	row_count: number;
	symbol_count: number;
	first_date: string;
	last_date: string;
	new_count: number;
	unchanged_count: number;
	corrected_count: number;
	expires_at: string;
	expired: number;
};

type ImportRow = {
	import_id: string;
	preview_id: string;
	dataset_id: string;
	committed_at: string;
	allow_corrections: number;
	instrument_ids_json: string;
	artifact_hash: string | null;
};

type InstrumentRow = {
	instrument_id: string;
	dataset_id: string;
	market: Market;
	symbol: string;
	metadata_json: string;
};
type HistoryRow = {
	session: string;
	revision: string;
	committed_at: string;
	artifact_hash: string;
	bar_offset: number;
};

export interface MarketCsvPreview {
	previewId: string;
	datasetId: string;
	label: string;
	metadata: OwnerCsvMetadata;
	rowCount: number;
	symbolCount: number;
	firstDate: string;
	lastDate: string;
	counts: Counts;
	sample: (Prices & { symbol: string; classification: Classification })[];
	expiresAt: string;
}

export interface MarketCsvReceipt {
	importId: string;
	previewId: string;
	datasetId: string;
	counts: Counts;
	rowCount: number;
	symbolCount: number;
	committedAt: string;
	allowCorrections: boolean;
	instrumentIds: string[];
}

export interface MarketCsvHistory {
	instrument: Instrument;
	metadata: OwnerCsvMetadata;
	bars: Bar[];
	limited: boolean;
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const instrumentId = (datasetId: string, symbol: string) => `csv:${datasetId}:${symbol}`;
const headKey = (id: string, session: string) => `${id}/${session}`;
const artifactKey = (hash: string) => `${artifactPrefix}${hash}.json`;
const classifications = (row: PreviewRow): Counts => ({
	new: row.new_count,
	unchanged: row.unchanged_count,
	corrected: row.corrected_count
});

function storedMetadata(json: string): OwnerCsvMetadata {
	try {
		const parsed = parseOwnerCsvMetadata(JSON.parse(json));
		if (JSON.stringify(parsed) === json) return parsed;
	} catch (cause) {
		throw new Error('Invalid saved CSV metadata', { cause });
	}
	throw new Error('Invalid saved CSV metadata');
}

function decodeInstrument(row: InstrumentRow) {
	const metadata = storedMetadata(row.metadata_json);
	if (
		!idPattern.test(row.instrument_id) ||
		row.instrument_id !== instrumentId(row.dataset_id, row.symbol) ||
		row.market !== metadata.market
	) {
		throw new Error('Invalid stored CSV instrument');
	}
	const instrument: Instrument = {
		id: row.instrument_id,
		symbol: row.symbol,
		name: row.symbol,
		provider: 'csv',
		market: metadata.market,
		mic: metadata.mic,
		currency: metadata.currency,
		timezone: metadata.timezone,
		asset: metadata.asset
	};
	return { instrument, metadata };
}

function makeReceipt(row: ImportRow, preview: PreviewRow): MarketCsvReceipt {
	const ids: unknown = JSON.parse(row.instrument_ids_json);
	if (
		!uuidPattern.test(row.import_id) ||
		row.preview_id !== preview.preview_id ||
		row.dataset_id !== preview.dataset_id ||
		!Array.isArray(ids) ||
		ids.length !== preview.symbol_count ||
		new Set(ids).size !== ids.length ||
		!ids.every(
			(id: unknown) =>
				typeof id === 'string' && idPattern.test(id) && id.startsWith(`csv:${preview.dataset_id}:`)
		) ||
		!Number.isFinite(Date.parse(row.committed_at)) ||
		![0, 1].includes(row.allow_corrections) ||
		row.artifact_hash !==
			(preview.unchanged_count === preview.row_count ? null : preview.normalized_sha256)
	) {
		throw new Error('Invalid stored CSV receipt');
	}
	return {
		importId: row.import_id,
		previewId: row.preview_id,
		datasetId: row.dataset_id,
		counts: classifications(preview),
		rowCount: preview.row_count,
		symbolCount: preview.symbol_count,
		committedAt: row.committed_at,
		allowCorrections: Boolean(row.allow_corrections),
		instrumentIds: ids
	};
}

async function prepareImport(file: Uint8Array, input: unknown, now: number) {
	const parsed = parseOwnerCsv(file, input, now);
	const { metadata } = parsed;
	const datasetId = await sha256(encode(metadata));
	const rows: ArtifactRow[] = parsed.groups.flatMap(({ symbol, rows }) =>
		rows.map((row) => ({
			instrumentId: instrumentId(datasetId, symbol),
			session: row.session,
			open: row.open,
			high: row.high,
			low: row.low,
			close: row.close,
			volume: row.volume,
			adjustedClose: row.adjustedClose
		}))
	);
	const bytes = encode({ version: policyVersion, datasetId, rows });
	if (bytes.byteLength > maxArtifactBytes)
		throw new Error('Normalized CSV artifact exceeds its limit');
	const [raw, normalized, revisions] = await Promise.all([
		sha256(new Uint8Array(file)),
		sha256(bytes),
		Promise.all(rows.map((row) => sha256(encode(row))))
	]);
	const pointers = rows.map((row, offset): Pointer => [
		row.instrumentId,
		row.session,
		revisions[offset],
		offset
	]);
	return { parsed, datasetId, rows, bytes, raw, normalized, pointers };
}

type PreparedImport = Awaited<ReturnType<typeof prepareImport>>;

function compare(pointers: readonly Pointer[], heads: ReadonlyMap<string, string>) {
	const counts = { new: 0, unchanged: 0, corrected: 0 };
	const changed: Pointer[] = [];
	const classes = pointers.map((row): Classification => {
		const [id, session, revision] = row;
		const current = heads.get(headKey(id, session));
		const classification =
			current === undefined ? 'new' : current === revision ? 'unchanged' : 'corrected';
		counts[classification]++;
		if (classification !== 'unchanged') changed.push(row);
		return classification;
	});
	return { counts, changed, classes };
}

function shiftSession(date: string, days: number): string {
	return new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
}

export class MarketCsvImportStore {
	private readonly db: D1Database;
	private readonly bucket: CsvBucket;

	constructor(db: D1Database, bucket: CsvBucket) {
		this.db = db;
		this.bucket = bucket;
	}

	private async readHeads(input: PreparedImport) {
		const [dataset, heads] = await this.db.batch<{
			generation: number;
			instrument_id: string;
			session: string;
			revision: string;
		}>([
			this.db
				.prepare('SELECT generation FROM market_csv_datasets WHERE dataset_id = ?')
				.bind(input.datasetId),
			this.db
				.prepare(
					`SELECT h.instrument_id, h.session, o.revision FROM json_each(?1) p
				JOIN market_csv_heads h ON h.instrument_id = json_extract(p.value, '$[0]') AND h.session = json_extract(p.value, '$[1]')
				JOIN market_csv_observations o USING (instrument_id, session, import_id)`
				)
				.bind(JSON.stringify(input.pointers.map(([id, session]) => [id, session])))
		]);
		return {
			generation: dataset.results[0]?.generation ?? 0,
			...compare(
				input.pointers,
				new Map(heads.results.map((row) => [headKey(row.instrument_id, row.session), row.revision]))
			)
		};
	}

	async preview(
		file: Uint8Array,
		metadata: OwnerCsvMetadataInput,
		now = Date.now()
	): Promise<MarketCsvPreview> {
		const input = await prepareImport(file, metadata, now);
		const { counts, generation, classes } = await this.readHeads(input);
		const { parsed, datasetId } = input;
		const previewId = crypto.randomUUID();
		const expiresAt = await this.db
			.prepare(
				`INSERT INTO market_csv_previews
			(preview_id, dataset_id, policy_version, raw_sha256, normalized_sha256, metadata_json,
			generation, row_count, symbol_count, first_date, last_date, new_count, unchanged_count, corrected_count, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 minutes'))
			RETURNING expires_at`
			)
			.bind(
				previewId,
				datasetId,
				policyVersion,
				input.raw,
				input.normalized,
				JSON.stringify(parsed.metadata),
				generation,
				parsed.rowCount,
				parsed.groups.length,
				parsed.from,
				parsed.to,
				counts.new,
				counts.unchanged,
				counts.corrected
			)
			.first<string>('expires_at');
		if (!expiresAt) throw new Error('CSV preview was not saved');
		return {
			previewId,
			datasetId,
			label: `${parsed.metadata.market} · ${parsed.metadata.mic} · ${parsed.metadata.asset}`,
			metadata: parsed.metadata,
			rowCount: parsed.rowCount,
			symbolCount: parsed.groups.length,
			firstDate: parsed.from,
			lastDate: parsed.to,
			counts,
			expiresAt,
			sample: input.rows.slice(0, 25).map(({ instrumentId, ...prices }, offset) => ({
				...prices,
				symbol: instrumentId.slice(instrumentId.lastIndexOf(':') + 1),
				classification: classes[offset]
			}))
		};
	}

	private async previewRow(id: string): Promise<PreviewRow> {
		const row = await this.db
			.prepare(
				`SELECT *, expires_at <= ${dbNow} AS expired
			FROM market_csv_previews WHERE preview_id = ?`
			)
			.bind(id)
			.first<PreviewRow>();
		if (!row)
			throw new MarketCsvImportError(404, 'preview_not_found', 'CSV preview was not found.');
		return row;
	}

	private receiptRow(previewId: string): Promise<ImportRow | null> {
		return this.db
			.prepare('SELECT * FROM market_csv_imports WHERE preview_id = ?')
			.bind(previewId)
			.first<ImportRow>();
	}

	private async readArtifact(hash: string): Promise<Uint8Array<ArrayBuffer>> {
		if (!hashPattern.test(hash)) throw new Error('Invalid CSV artifact hash');
		const object = await this.bucket.get(artifactKey(hash));
		if (
			!object ||
			!Number.isSafeInteger(object.size) ||
			object.size < 1 ||
			object.size > maxArtifactBytes
		) {
			throw new Error('Missing or oversized CSV artifact');
		}
		const bytes = new Uint8Array(await object.arrayBuffer());
		if (bytes.byteLength !== object.size || (await sha256(bytes)) !== hash)
			throw new Error('CSV artifact hash mismatch');
		return bytes;
	}

	private async persistArtifact(input: PreparedImport): Promise<void> {
		const saved = await this.bucket.put(artifactKey(input.normalized), input.bytes, {
			sha256: input.normalized,
			onlyIf: { etagDoesNotMatch: '*' },
			httpMetadata: { contentType: 'application/json' }
		});
		if (saved === null) await this.readArtifact(input.normalized);
	}

	private async apply(
		preview: PreviewRow,
		input: PreparedImport,
		changed: Pointer[],
		allowCorrections: boolean
	) {
		const importId = crypto.randomUUID();
		const datasetInstruments = input.parsed.groups.map(({ symbol }) => [
			instrumentId(input.datasetId, symbol),
			symbol
		]);
		const changedJson = JSON.stringify(changed);
		const rowValues = `json_extract(e.value,'$[0]'), json_extract(e.value,'$[1]')`;
		const changedSource = `FROM market_csv_imports i CROSS JOIN json_each(?2) e WHERE i.import_id = ?1`;
		const statements = [
			this.db
				.prepare(
					`INSERT INTO market_csv_imports
			(import_id, preview_id, dataset_id, committed_at, allow_corrections, instrument_ids_json, artifact_hash)
			SELECT ?1, p.preview_id, p.dataset_id, ${dbNow}, ?2, ?3, ?4 FROM market_csv_previews p
			WHERE p.preview_id = ?5 AND p.expires_at > ${dbNow} AND p.policy_version = ?6
				AND p.generation = COALESCE((SELECT generation FROM market_csv_datasets WHERE dataset_id = p.dataset_id), 0)
				AND (p.corrected_count = 0 OR ?2 = 1)
			RETURNING *`
				)
				.bind(
					importId,
					Number(allowCorrections),
					JSON.stringify(datasetInstruments.map(([id]) => id)),
					changed.length ? input.normalized : null,
					preview.preview_id,
					policyVersion
				)
		];
		if (changed.length) {
			statements.push(
				this.db
					.prepare(
						`INSERT INTO market_csv_datasets (dataset_id, metadata_json, generation)
					SELECT i.dataset_id, p.metadata_json, 1 FROM market_csv_imports i
					JOIN market_csv_previews p USING (preview_id) WHERE i.import_id = ?
					ON CONFLICT (dataset_id) DO UPDATE SET generation = generation + 1`
					)
					.bind(importId),
				this.db
					.prepare(
						`INSERT INTO market_csv_instruments (instrument_id, dataset_id, market, symbol)
					SELECT json_extract(e.value,'$[0]'), i.dataset_id, ?3, json_extract(e.value,'$[1]')
					${changedSource} ON CONFLICT (instrument_id) DO NOTHING`
					)
					.bind(importId, JSON.stringify(datasetInstruments), input.parsed.metadata.market),
				this.db
					.prepare(
						`INSERT INTO market_csv_revisions
					(instrument_id, session, revision, first_import_id, bar_offset, first_available_at)
					SELECT ${rowValues}, json_extract(e.value,'$[2]'), i.import_id, json_extract(e.value,'$[3]'), i.committed_at
					${changedSource} ON CONFLICT (instrument_id, session, revision) DO NOTHING`
					)
					.bind(importId, changedJson),
				this.db
					.prepare(
						`INSERT INTO market_csv_observations (instrument_id, session, import_id, revision, bar_offset)
					SELECT ${rowValues}, i.import_id, json_extract(e.value,'$[2]'), json_extract(e.value,'$[3]')
					${changedSource}`
					)
					.bind(importId, changedJson),
				this.db
					.prepare(
						`INSERT INTO market_csv_heads (instrument_id, session, import_id)
					SELECT instrument_id, session, import_id FROM market_csv_observations WHERE import_id = ?
					ON CONFLICT (instrument_id, session) DO UPDATE SET import_id = excluded.import_id`
					)
					.bind(importId)
			);
		}
		const [receipt] = await this.db.batch<ImportRow>(statements);
		return receipt.results[0] ?? null;
	}

	async commit(
		previewId: string,
		file: Uint8Array,
		allowCorrections: boolean,
		now = Date.now()
	): Promise<MarketCsvReceipt> {
		if (file.byteLength > CSV_PRICE_LIMITS.fileBytes) {
			throw new CsvPriceParseError(413, 'file_too_large', [
				{ line: null, field: null, code: 'file_too_large' }
			]);
		}
		if (!uuidPattern.test(previewId))
			throw new MarketCsvImportError(400, 'invalid_preview', 'Use a valid CSV preview ID.');
		const preview = await this.previewRow(previewId);
		if (preview.policy_version !== policyVersion)
			throw new MarketCsvImportError(
				409,
				'stale_preview',
				'Preview the file again before importing.'
			);
		const original = await this.receiptRow(previewId);
		if (!original && preview.expired)
			throw new MarketCsvImportError(
				409,
				'preview_expired',
				'CSV preview expired. Preview the file again.'
			);
		if ((await sha256(new Uint8Array(file))) !== preview.raw_sha256) {
			throw new MarketCsvImportError(
				409,
				'preview_file_changed',
				'Use the same file that was previewed.'
			);
		}
		const input = await prepareImport(file, storedMetadata(preview.metadata_json), now);
		if (
			input.normalized !== preview.normalized_sha256 ||
			input.datasetId !== preview.dataset_id ||
			input.parsed.rowCount !== preview.row_count ||
			input.parsed.groups.length !== preview.symbol_count ||
			input.parsed.from !== preview.first_date ||
			input.parsed.to !== preview.last_date
		) {
			throw new MarketCsvImportError(
				409,
				'stale_preview',
				'Preview the file again before importing.'
			);
		}
		if (original) return makeReceipt(original, preview);
		if (preview.corrected_count > 0 && allowCorrections !== true) {
			throw new MarketCsvImportError(
				409,
				'corrections_required',
				'Approve the price corrections before importing.'
			);
		}
		const snapshot = await this.readHeads(input);
		if (
			snapshot.generation !== preview.generation ||
			JSON.stringify(snapshot.counts) !== JSON.stringify(classifications(preview))
		) {
			const raced = await this.receiptRow(previewId);
			if (raced) return makeReceipt(raced, preview);
			throw new MarketCsvImportError(
				409,
				'stale_preview',
				'CSV history changed. Preview the file again.'
			);
		}
		if (snapshot.changed.length) await this.persistArtifact(input);
		try {
			const receipt = await this.apply(preview, input, snapshot.changed, allowCorrections === true);
			if (receipt) return makeReceipt(receipt, preview);
		} catch (error) {
			const raced = await this.receiptRow(previewId);
			if (raced) return makeReceipt(raced, preview);
			throw error;
		}
		const raced = await this.receiptRow(previewId);
		if (raced) return makeReceipt(raced, preview);
		if ((await this.previewRow(previewId)).expired)
			throw new MarketCsvImportError(
				409,
				'preview_expired',
				'CSV preview expired. Preview the file again.'
			);
		throw new MarketCsvImportError(
			409,
			'stale_preview',
			'CSV history changed. Preview the file again.'
		);
	}

	async listInstruments(
		options: { market?: Market; search?: string; limit?: number; offset?: number } = {}
	) {
		const search = (options.search ?? '').trim().toUpperCase().slice(0, 64);
		const limit = Number.isSafeInteger(options.limit)
			? Math.min(100, Math.max(1, options.limit!))
			: 50;
		const offset = Number.isSafeInteger(options.offset) ? Math.max(0, options.offset!) : 0;
		const where = `WHERE (?1 IS NULL OR i.market = ?1) AND instr(i.symbol, ?2) > 0`;
		const [list, count] = await this.db.batch<InstrumentRow & { total: number }>([
			this.db
				.prepare(
					`SELECT i.*, d.metadata_json FROM market_csv_instruments i JOIN market_csv_datasets d USING (dataset_id)
				${where} ORDER BY i.symbol, i.instrument_id LIMIT ?3 OFFSET ?4`
				)
				.bind(options.market ?? null, search, limit, offset),
			this.db
				.prepare(`SELECT count(*) AS total FROM market_csv_instruments i ${where}`)
				.bind(options.market ?? null, search)
		]);
		return {
			instruments: list.results.map((row) => {
				const { instrument, metadata } = decodeInstrument(row);
				return { ...instrument, csvMetadata: metadata };
			}),
			total: count.results[0].total
		};
	}

	async history(
		id: string,
		range: { from?: string; to?: string } = {}
	): Promise<MarketCsvHistory | null> {
		if (!idPattern.test(id)) return null;
		if (
			(range.from !== undefined && !isProviderSession(range.from)) ||
			(range.to !== undefined && !isProviderSession(range.to))
		) {
			throw new MarketCsvImportError(
				400,
				'invalid_history_range',
				'Use valid dates for CSV history.'
			);
		}
		const stored = await this.db
			.prepare(
				`SELECT i.*, d.metadata_json FROM market_csv_instruments i
			JOIN market_csv_datasets d USING (dataset_id) WHERE instrument_id = ?`
			)
			.bind(id)
			.first<InstrumentRow>();
		if (!stored) return null;
		const { instrument, metadata } = decodeInstrument(stored);
		if ((await sha256(encode(metadata))) !== stored.dataset_id)
			throw new Error('CSV dataset metadata hash mismatch');
		const latest = await this.db
			.prepare('SELECT max(session) AS latest FROM market_csv_heads WHERE instrument_id = ?')
			.bind(id)
			.first<string>('latest');
		if (!latest) throw new Error('CSV instrument has no committed observations');
		const to = range.to ?? (range.from ? shiftSession(range.from, maxHistoryDays - 1) : latest);
		const from = range.from ?? shiftSession(to, -(maxHistoryDays - 1));
		if (from > to || Date.parse(to) - Date.parse(from) >= maxHistoryDays * dayMs) {
			throw new MarketCsvImportError(
				400,
				'invalid_history_range',
				'CSV history is limited to 366 calendar days.'
			);
		}
		const { results } = await this.db
			.prepare(
				`SELECT h.session, o.revision, i.committed_at, i.artifact_hash, o.bar_offset
			FROM market_csv_heads h JOIN market_csv_observations o USING (instrument_id, session, import_id)
			JOIN market_csv_imports i USING (import_id)
			WHERE h.instrument_id = ? AND h.session BETWEEN ? AND ? ORDER BY h.session DESC LIMIT ?`
			)
			.bind(id, from, to, maxHistoryDays)
			.all<HistoryRow>();
		const references = new Map<string, HistoryRow[]>();
		let limited = false;
		for (const row of results) {
			const group = references.get(row.artifact_hash);
			if (!group && references.size === maxHistoryArtifacts) {
				limited = true;
				break;
			}
			if (group) group.push(row);
			else references.set(row.artifact_hash, [row]);
		}
		const bars: Bar[] = [];
		for (const [hash, pointers] of references) {
			const decoded: unknown = JSON.parse(
				new TextDecoder('utf-8', { fatal: true }).decode(await this.readArtifact(hash))
			);
			if (
				!decoded ||
				typeof decoded !== 'object' ||
				!('version' in decoded) ||
				decoded.version !== policyVersion ||
				!('datasetId' in decoded) ||
				decoded.datasetId !== stored.dataset_id ||
				!('rows' in decoded) ||
				!Array.isArray(decoded.rows) ||
				decoded.rows.length < 1 ||
				decoded.rows.length > CSV_PRICE_LIMITS.rows
			) {
				throw new Error('Invalid CSV artifact envelope');
			}
			for (const pointer of pointers) {
				const row = decoded.rows[pointer.bar_offset] as ArtifactRow | undefined;
				if (
					!Number.isSafeInteger(pointer.bar_offset) ||
					pointer.bar_offset < 0 ||
					row?.instrumentId !== id ||
					row.session !== pointer.session ||
					!isProviderSession(row.session) ||
					!Number.isFinite(Date.parse(pointer.committed_at)) ||
					![row.open, row.high, row.low, row.close].every(
						(value) => typeof value === 'number' && Number.isFinite(value) && value > 0
					) ||
					row.high < Math.max(row.close, row.open) ||
					row.low > Math.min(row.close, row.open) ||
					(row.volume !== null &&
						(!metadata.volumeBasis || !Number.isFinite(row.volume) || row.volume < 0)) ||
					(row.adjustedClose !== null &&
						(!metadata.adjustedCloseBasis ||
							!Number.isFinite(row.adjustedClose) ||
							row.adjustedClose <= 0)) ||
					(await sha256(encode(row))) !== pointer.revision
				)
					throw new Error('CSV artifact does not match its index');
				bars.push({
					session: row.session,
					open: row.open,
					high: row.high,
					low: row.low,
					close: row.close,
					volume: row.volume,
					adjustedClose: row.adjustedClose,
					basis: metadata.basis,
					volumeBasis: row.volume === null ? undefined : (metadata.volumeBasis ?? undefined),
					revision: pointer.revision,
					availableAt: pointer.committed_at
				});
			}
		}
		bars.sort((left, right) => left.session.localeCompare(right.session));
		return { instrument, metadata, bars, limited };
	}
}
