import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { FeatureSnapshot } from '@trendivis/contracts';
import {
	parseV03ScreenQuery,
	type V03Candidate,
	type V03InstrumentAnalysis,
	type V03MarketAnalysis,
	type V03Score
} from '@trendivis/core';
import {
	FixtureScreenStore,
	selectV03ScreenInstruments
} from '../../apps/web/src/lib/server/v03/screening.ts';

const query = { version: 'v1', where: { field: 'rsi_14', op: 'gte', value: 55 } };

function createStore() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(
		readFileSync(new URL('../../migrations/004_analysis_screens.sql', import.meta.url), 'utf8')
	);
	const db = {
		prepare(statement: string) {
			const prepared = sql.prepare(statement);
			return {
				bind(...values: string[]) {
					return {
						async first() {
							return prepared.get(...values) ?? null;
						},
						async all() {
							return { results: prepared.all(...values) };
						}
					};
				}
			} as unknown as D1PreparedStatement;
		}
	};
	return { sql, store: new FixtureScreenStore(db) };
}

test('saves canonical versioned queries by market and replaces the same screen name', async () => {
	const { sql, store } = createStore();
	try {
		await assert.rejects(store.save('JP', ' ', query), /name/i);
		await assert.rejects(
			store.save('JP', 'Swing', { ...query, where: { ...query.where, value: '55' } }),
			/value/i
		);
		assert.deepEqual(await store.list('JP'), []);
		const saved = await store.save('JP', ' Swing ', query);
		assert.deepEqual(saved, { name: 'Swing', query: JSON.stringify(query) });
		assert.deepEqual(await store.list('US'), []);
		const replacement = { ...query, where: { ...query.where, value: 60 } };
		await store.save('JP', 'Swing', replacement);
		assert.deepEqual(await store.list('JP'), [
			{ name: 'Swing', query: JSON.stringify(replacement) }
		]);
		const metadata = sql
			.prepare('SELECT query_version, updated_at FROM analysis_saved_screens')
			.get();
		assert.equal(metadata?.query_version, 'v1');
		assert.equal(typeof metadata?.updated_at, 'string');
	} finally {
		sql.close();
	}
});

test('caps screens per market and lets an existing save be edited at capacity', async () => {
	const { sql, store } = createStore();
	try {
		await Promise.all(
			Array.from({ length: 20 }, (_, index) => store.save('JP', `screen ${index}`, query))
		);
		await assert.rejects(store.save('JP', 'overflow', query), /20/);
		assert.equal((await store.list('JP')).length, 20);
		await store.save('JP', 'screen 0', query);
		await store.save('US', 'overflow', query);
		assert.equal((await store.list('US')).length, 1);
	} finally {
		sql.close();
	}
});

function instrument(
	instrument_id: string,
	rsi: number,
	candidate: V03Candidate | null = null
): V03InstrumentAnalysis {
	const snapshot: FeatureSnapshot = {
		instrument_id,
		market: 'JP',
		session: '2026-12-01',
		available_at: '2026-12-01T08:00:00Z',
		feature_version: 'fixture',
		input_revision: 'revision',
		price_basis: 'raw',
		features: { rsi_14: rsi },
		validity: { rsi_14: true },
		unavailable_reasons: {},
		quality_flags: []
	};
	const score: V03Score = {
		status: 'unscorable',
		score: null,
		grade: null,
		groups: null,
		penalty: null,
		missing: []
	};
	return {
		instrument_id,
		snapshot,
		eligibility: { status: 'eligible', reason: null, median_turnover: 100_000_000 },
		scores: { bull: score, bear: score },
		candidate,
		ranks: { relative_strength_percentile: null, momentum_percentile: null }
	};
}

test('screens eligible snapshot rows without dropping noncandidates or renumbering ranks', () => {
	const ranked: V03Candidate = {
		instrument_id: 'RANKED',
		market: 'JP',
		session: '2026-12-01',
		direction: 'bull',
		score: 100,
		grade: 'S',
		event_ids: [],
		strategy_ids: [],
		research_eligible: true
	};
	const excluded = instrument('EXCLUDED', 98);
	excluded.eligibility = {
		status: 'excluded',
		reason: 'below_minimum_turnover',
		median_turnover: 8
	};
	const publication: V03MarketAnalysis = {
		market: 'JP',
		session: '2026-12-01',
		strategy_version: 'fixture',
		events: [],
		rankings: [{ ...ranked, rank: 4 }],
		instruments: [
			instrument('PASSES', 70),
			instrument('MISSES', 40),
			excluded,
			instrument('RANKED', 63, ranked)
		]
	};
	assert.deepEqual(
		selectV03ScreenInstruments(publication, parseV03ScreenQuery(query)).map(
			({ instrument_id, rank }) => [instrument_id, rank]
		),
		[
			['RANKED', 4],
			['PASSES', null]
		]
	);
});
