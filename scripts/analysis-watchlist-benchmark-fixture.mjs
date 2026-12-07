import assert from 'node:assert/strict';
import { OFFLINE_FEATURE_VERSION } from '../apps/web/src/lib/server/v03/fixture.ts';
import { prepareV03MarketChunk, V03_ANALYSIS_CONFIG } from '../packages/core/src/index.ts';
import { v03Grade } from '../packages/core/src/v03-score.ts';
import { exchangeSessions, jQuantsIssueCode } from '../packages/providers/src/index.ts';

export const session = '2026-09-18';
export const observedAt = `${session}T08:30:00.000Z`;
export const cutoff = `${session}T09:00:00.000Z`;
export const calendar = exchangeSessions('JP', '2025-01-01', session).slice(-301);
export const benchmarkId = 'jquants:TOPIX';
const symbolLength = 4;

assert.equal(calendar.length, 301);
assert.equal(calendar.at(-1).date, session);

function instrumentFor(code, index) {
	const isIndex = code === 'TOPIX';
	return {
		id: `jquants:${code}`,
		provider: 'jquants',
		symbol: code,
		name: isIndex ? 'Fabricated TOPIX benchmark' : `Fabricated JP equity ${index + 1}`,
		market: 'JP',
		mic: 'XTKS',
		currency: 'JPY',
		timezone: 'Asia/Tokyo',
		asset: isIndex ? 'index' : 'stock'
	};
}

function fabricate(code, index) {
	const instrument = instrumentFor(code, index);
	const isIndex = instrument.asset === 'index';
	const bars = calendar.map(({ date }, day) => {
		const trend = Math.floor((day * ((index % 6) + 2)) / 30);
		const cycle = ((day * ((index % 13) + 2) + index * 7) % 37) - 18;
		const shock = !isIndex && date === session ? [70, -50, 0, 15][index % 4] : 0;
		const close = (isIndex ? 2500 : 650 + 8 * index) + trend + cycle + shock;
		const open = close + ((day + index) % 9) - 4;
		return {
			session: date,
			revision: `fabricated-v1:${code}:${date}`,
			open,
			high: Math.max(open, close) + 3 + (day % 5),
			low: Math.min(open, close) - 3 - (day % 4),
			close,
			volume: isIndex ? null : 1_500_000 + ((index * 12379 + day * 7391) % 550_000),
			...(isIndex ? {} : { volumeBasis: 'raw', adjustment: { kind: 'none', factor: 1 } }),
			adjustedClose: null,
			basis: 'raw',
			availableAt: observedAt
		};
	});
	return { instrument, bars, from: calendar[0].date, to: session, observedAt, requests: 0 };
}

function* fabricateImports(codes) {
	for (const [index, code] of codes.entries()) yield fabricate(code, index);
	yield fabricate('TOPIX', 0);
}

export function* watchlistBatches(symbols, maximumLength) {
	assert.ok(symbols.every((symbol) => symbol.length === symbolLength));
	const batchSize = Math.floor((maximumLength + 1) / (symbolLength + 1));
	assert.ok(batchSize > 0);
	for (let offset = 0; offset < symbols.length; offset += batchSize) {
		yield symbols.slice(offset, offset + batchSize);
	}
}

export function makeFixture(count) {
	const symbols = Array.from({ length: count }, (_, index) => String(1000 + index));
	const codes = symbols.map(jQuantsIssueCode);
	assert.deepEqual(
		codes,
		symbols.map((symbol) => `${symbol}0`)
	);
	return { symbols, imports: fabricateImports(codes) };
}

function stagedScore(index) {
	if (index % 23 === 0) {
		return {
			status: 'unscorable',
			score: null,
			grade: null,
			groups: null,
			penalty: null,
			missing: ['rvol_20']
		};
	}
	const groups = {
		trend: 20 + (index % 6),
		momentum: 15 + (index % 6),
		volume: 15 + (index % 5),
		structure: 15,
		relative: 10
	};
	const score = Object.values(groups).reduce((sum, value) => sum + value, 0);
	return {
		status: 'scored',
		score,
		grade: v03Grade(score, V03_ANALYSIS_CONFIG),
		groups,
		penalty: 0,
		missing: []
	};
}

function stagedSummary(id, index) {
	const excluded = index % 19 === 0;
	const rank = (position) => ({
		relativeStrength: position % 11 === 0 ? null : position % 97,
		returns: position % 13 === 0 ? null : [position % 43, (position * 3) % 71]
	});
	return {
		id,
		snapshot: {
			instrument_id: id,
			market: 'JP',
			session,
			available_at: observedAt,
			feature_version: OFFLINE_FEATURE_VERSION,
			price_basis: 'split_adjusted',
			input_revision: `sha256:${'a'.repeat(64)}`,
			features: { rvol_20: 1.5 },
			validity: { rvol_20: true },
			unavailable_reasons: {},
			quality_flags: []
		},
		eligibility: {
			status: excluded ? 'excluded' : 'eligible',
			reason: excluded ? 'insufficient_turnover' : null,
			median_turnover: excluded ? 1 : 80_000_000
		},
		scores: { bull: stagedScore(index), bear: stagedScore(index + 2) },
		qualityFlags: [],
		currentRankInput: excluded ? null : rank(index),
		previousRankInput: excluded || index % 29 === 0 ? null : rank(index + 53),
		triggers: index % 3 === 0 ? [{ strategy: 'breakout_20', direction: 'bull' }] : []
	};
}

export function makeStagedFixture(count, partSize) {
	const { symbols } = makeFixture(count);
	const stocks = symbols.map((symbol, index) => instrumentFor(jQuantsIssueCode(symbol), index));
	const { context } = prepareV03MarketChunk({
		market: 'JP',
		session,
		asOf: observedAt,
		sessions: calendar.map(({ date }) => date),
		instruments: []
	});
	function* parts() {
		for (let offset = 0; offset < stocks.length; offset += partSize) {
			const instruments = stocks.slice(offset, offset + partSize);
			yield {
				partIndex: offset / partSize,
				instruments,
				chunk: {
					context,
					instruments: instruments.map(({ id }, index) => stagedSummary(id, offset + index))
				}
			};
		}
	}
	return { stocks, benchmark: instrumentFor('TOPIX', 0), parts };
}
