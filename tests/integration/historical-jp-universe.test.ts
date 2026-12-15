import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type { Instrument } from '@trendivis/contracts';
import { Miniflare } from 'miniflare';
import { HistoricalJpUniverse } from '../../apps/web/src/lib/server/historical-jp-universe.ts';

const runtime = new Miniflare({
	modules: true,
	script: 'export default { fetch() { return new Response(null); } }',
	d1Databases: ['DB']
});
const session = '2026-12-01';
const asOf = '2026-12-01T09:00:00.000Z';
const known = Date.parse('2026-12-07T08:00:00.000Z');
let db: Awaited<ReturnType<typeof runtime.getD1Database>>;
let universe: HistoricalJpUniverse;

function instrument(code: string, name = code): Instrument {
	return {
		id: `jquants:${code}`,
		provider: 'jquants',
		symbol: code,
		name,
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: 'stock'
	};
}

async function capture({
	id,
	date,
	completedAt,
	priceAt = completedAt,
	mode = 'live',
	indexed = 1,
	members = [],
	prices = []
}: {
	id: string;
	date: string;
	completedAt: string;
	priceAt?: string;
	mode?: 'live' | 'fixture';
	indexed?: 0 | 1;
	members?: Array<readonly [code: string, instrument: Instrument | object | null]>;
	prices?: string[];
}) {
	const statements = [
		db
			.prepare(
				`INSERT INTO market_daily_scans
			(id, mode, provider, exchange, session_date, status, available_at)
			VALUES (?, ?, 'jquants', 'JP', ?, 'complete', ?)`
			)
			.bind(id, mode, date, Date.parse(completedAt))
	];
	const page = db.prepare(
		`INSERT INTO market_jquants_pages (job_id, session_date, phase, ordinal, input_cursor, next_cursor,
			row_count, skipped_count, observed_at, artifact_key, artifact_sha256, symbols_indexed)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11)`
	);
	const middle = Math.ceil(members.length / 2);
	statements.push(
		page.bind(
			id,
			date,
			'master',
			1,
			null,
			'more',
			middle,
			completedAt,
			`${id}/master1`,
			'a'.repeat(64),
			1
		)
	);
	statements.push(
		page.bind(
			id,
			date,
			'master',
			2,
			'more',
			null,
			members.length - middle,
			completedAt,
			`${id}/master2`,
			'b'.repeat(64),
			1
		)
	);
	statements.push(
		page.bind(
			id,
			date,
			'prices',
			1,
			null,
			null,
			prices.length,
			priceAt,
			`${id}/prices`,
			'c'.repeat(64),
			indexed
		)
	);
	const master = db.prepare(`INSERT INTO market_jquants_master_entries_legacy
		(job_id, phase, ordinal, code, instrument_json) VALUES (?, 'master', ?, ?, ?)`);
	const price = db.prepare(`INSERT INTO market_jquants_price_entries
		(job_id, phase, ordinal, code, revision, item_offset) VALUES (?, 'prices', 1, ?, 'known-revision', ?)`);
	for (const [index, [code, value]] of members.entries())
		statements.push(
			master.bind(id, index < middle ? 1 : 2, code, value ? JSON.stringify(value) : null)
		);
	for (const [index, code] of prices.entries()) statements.push(price.bind(id, code, index));
	await db.batch(statements);
}

before(async () => {
	db = await runtime.getD1Database('DB');
	for (const name of [
		'010_market_import',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'080_market_jquants_compact_master'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await db.batch(
			sql
				.split(';')
				.filter((statement) => statement.trim())
				.map((statement) => db.prepare(statement))
		);
	}
	universe = new HistoricalJpUniverse(db, () => known);
});

after(async () => {
	await runtime.dispose();
});

test('reads the exact dated archived master including unsupported and listed issues without a price', async () => {
	await capture({
		id: 'archive',
		date: session,
		completedAt: asOf,
		members: [
			['000A0', instrument('000A0', 'Historic name')],
			['00010', instrument('00010')],
			['000B0', null]
		],
		prices: ['000A0', '000B0', '99990']
	});
	await capture({
		id: 'newer',
		date: '2026-12-02',
		completedAt: '2026-12-02T09:00:00.000Z',
		members: [
			['000A0', instrument('000A0', 'New name')],
			['000C0', instrument('000C0')]
		]
	});
	const archived = await universe.read({ session, asOf: '2026-12-01T09:00:00+00:00' });
	assert.deepEqual(archived, {
		session,
		asOf,
		next: null,
		snapshot: {
			jobId: 'archive',
			completedAt: asOf,
			masterPageCount: 2,
			members: 3,
			supported: 2,
			withPrice: 1
		},
		items: [
			{ code: '00010', instrument: instrument('00010'), hasPrice: false },
			{ code: '000A0', instrument: instrument('000A0', 'Historic name'), hasPrice: true },
			{ code: '000B0', instrument: null, hasPrice: true }
		]
	});
	assert.deepEqual(await universe.read({ session, asOf: '2026-12-01T08:59:59.999Z' }), {
		session,
		asOf: '2026-12-01T08:59:59.999Z',
		snapshot: null,
		items: [],
		next: null
	});
	assert.equal(
		(await universe.read({ session, asOf: '2026-12-01T09:00:00.000001Z' })).snapshot?.jobId,
		'archive'
	);
	const later = await universe.read({ session, asOf: '2026-12-06T09:00:00.000Z' });
	assert.equal(later.snapshot?.jobId, 'archive');
	assert.equal(later.items[1].instrument?.name, 'Historic name');
});

test('does not substitute later, fixture, unindexed or not-yet-observed scan data', async () => {
	await capture({
		id: 'fixture-only',
		date: '2026-12-03',
		mode: 'fixture',
		completedAt: '2026-12-03T09:00:00.000Z'
	});
	await capture({
		id: 'unindexed',
		date: '2026-12-04',
		indexed: 0,
		completedAt: '2026-12-04T09:00:00.000Z'
	});
	await capture({
		id: 'late-page',
		date: '2026-12-05',
		completedAt: '2026-12-05T08:00:00.000Z',
		priceAt: '2026-12-05T09:00:00.000Z'
	});
	for (const date of ['2026-12-03', '2026-12-04', '2026-12-05', '2026-11-30']) {
		const cutoff = date === '2026-12-05' ? `${date}T08:30:00.000Z` : `${date}T09:05:00.000Z`;
		assert.deepEqual(await universe.read({ session: date, asOf: cutoff }), {
			session: date,
			asOf: cutoff,
			snapshot: null,
			items: [],
			next: null
		});
	}
	const witnessed = await universe.read({
		session: '2026-12-05',
		asOf: '2026-12-05T09:00:00.000Z'
	});
	assert.equal(witnessed.snapshot?.jobId, 'late-page');
});

test('paginates the archived master with case-sensitive position and keeps exact whole-snapshot counts', async () => {
	const date = '2026-12-06';
	const cutoff = `${date}T09:00:00.000Z`;
	const members = Array.from({ length: 53 }, (_, i) => {
		const code = String(10000 + i);
		return [code, instrument(code)] as const;
	});
	await capture({ id: 'long', date, completedAt: cutoff, members, prices: ['10000', '10052'] });
	const first = await universe.read({ session: date, asOf: cutoff });
	assert.equal(first.items.length, 50);
	assert.equal(first.next, '10049');
	assert.ok(first.next);
	const tail = await universe.read({ session: date, asOf: cutoff, after: first.next });
	assert.deepEqual(tail.snapshot, first.snapshot);
	assert.deepEqual(
		tail.items.map(({ code }) => code),
		['10050', '10051', '10052']
	);
	assert.equal(tail.next, null);
	assert.equal(tail.snapshot?.withPrice, 2);
});

test('rejects invalid dates, non-UTC future instants and malformed historical metadata', async () => {
	for (const input of [
		{ session: '2026-02-30', asOf },
		{ session: '2026-12-08', asOf },
		{ session, asOf: '2026-12-01T09:00:00+09:00' },
		{ session, asOf: '2026-12-07T08:00:00.000001Z' },
		{ session, asOf, after: '000a0' },
		{ session, asOf, after: '000A' }
	])
		await assert.rejects(universe.read(input), { code: 'invalid_historical_universe' });

	const date = '2026-12-07';
	const cutoff = `${date}T08:00:00.000Z`;
	await capture({
		id: 'malformed',
		date,
		completedAt: cutoff,
		members: [['000A0', { name: 'bad' }]]
	});
	await assert.rejects(
		universe.read({ session: date, asOf: cutoff }),
		/invalid archived instrument/i
	);
});
