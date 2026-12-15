import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeSessions } from '@trendivis/providers';
import { buildJpInsightsSnapshot, JpInsightsSnapshotError } from './jp-snapshot.ts';

const instrument: Instrument = {
	id: 'jquants:12340',
	provider: 'jquants',
	symbol: '12340',
	name: 'Example',
	localizedNames: { ja: '例示' },
	market: 'JP',
	mic: 'XTKS',
	currency: 'JPY',
	timezone: 'Asia/Tokyo',
	asset: 'stock',
	jquants: { prodCat: '011', marketCode: '0111', s33Code: '0050' }
};

const sessions = exchangeSessions('JP', '2026-10-01', '2026-11-30')!
	.map(({ date }) => date)
	.slice(-30);

function bar(session: string, close: number): Bar {
	return {
		session,
		open: close,
		high: close,
		low: close,
		close,
		volume: 100,
		adjustedClose: null,
		adjustment: { factor: 1, kind: 'none' },
		availableAt: '2026-12-01T08:00:00.000Z',
		basis: 'raw',
		revision: `rev-${session}`
	};
}

test('JP snapshot retains only classified domestic common shares and leaves missing financials unknown', () => {
	const bars = sessions.map((session, index) => bar(session, 100 + index));
	const snapshot = buildJpInsightsSnapshot({
		session: sessions.at(-1)!,
		cutoff: '2026-12-01T08:00:00.000Z',
		instruments: [instrument],
		histories: new Map([[instrument.id, bars]]),
		topixChange: 0.01
	});
	assert.equal(snapshot.companies.length, 1);
	assert.equal(snapshot.companies[0].name, '例示');
	assert.equal(snapshot.companies[0].sector, '0050');
	assert.equal(snapshot.companies[0].sectorName, '水産・農林業');
	assert.equal(snapshot.companies[0].close, 129);
	assert.equal(snapshot.companies[0].previousAdjustedClose, 128);
	assert.equal(snapshot.companies[0].revenue, null);
	assert.equal(snapshot.companies[0].dividendPerShare, null);
	assert.equal(snapshot.companies[0].chart.length, 30);
	assert.equal(snapshot.companies[0].averageVolume5, 100);
	assert.equal(snapshot.companies[0].priorAverageVolume25, 100);
	assert.ok((snapshot.companies[0].volatility20 ?? 0) > 0);
	assert.equal(snapshot.companies[0].trendChanged, 'none');
	assert.ok(snapshot.companies[0].benchmarkRelativeChange !== null);
	assert.deepEqual(snapshot.benchmark, { name: 'TOPIX', change: 0.01 });
});

test('extended JP charts preserve missing sessions instead of shifting the prior close', () => {
	const missingPrior = sessions.at(-2)!;
	const bars = sessions
		.filter((date) => date !== missingPrior)
		.map((session, index) => bar(session, 100 + index));
	const snapshot = buildJpInsightsSnapshot({
		session: sessions.at(-1)!,
		cutoff: '2026-12-01T08:00:00.000Z',
		instruments: [instrument],
		histories: new Map([[instrument.id, bars]]),
		historySessions: sessions
	});
	assert.equal(snapshot.companies[0].chart.length, 30);
	assert.deepEqual(snapshot.companies[0].chart.at(-2), { date: missingPrior, close: null });
	assert.equal(snapshot.companies[0].previousAdjustedClose, null);
});

test('JP snapshot refuses legacy or unsupported master rows without classification evidence', () => {
	assert.throws(
		() =>
			buildJpInsightsSnapshot({
				session: '2026-11-30',
				cutoff: '2026-12-01T08:00:00.000Z',
				instruments: [{ ...instrument, jquants: undefined }],
				histories: new Map()
			}),
		JpInsightsSnapshotError
	);
});

test('JP trend values remain unknown when adjustment coverage is incomplete', () => {
	const incomplete = sessions.map((session, index) => {
		const value = bar(session, 100 + index);
		if (index === 5) delete value.adjustment;
		return value;
	});
	const snapshot = buildJpInsightsSnapshot({
		session: sessions.at(-1)!,
		cutoff: '2026-12-01T08:00:00.000Z',
		instruments: [instrument],
		histories: new Map([[instrument.id, incomplete]])
	});
	assert.equal(snapshot.companies[0].average25, null);
	assert.ok(snapshot.companies[0].chart.every(({ close }) => close === null));
});

test('JP split factors adjust earlier closes onto the final share basis', () => {
	const bars = sessions.map((session, index) => {
		const value = bar(session, index < 12 ? 1600 : 800);
		if (index === 12) value.adjustment = { factor: 0.5, kind: 'split' };
		return value;
	});
	const snapshot = buildJpInsightsSnapshot({
		session: sessions.at(-1)!,
		cutoff: '2026-12-01T08:00:00.000Z',
		instruments: [instrument],
		histories: new Map([[instrument.id, bars]])
	});
	assert.equal(snapshot.companies[0].chart[0].close, 800);
	assert.equal(snapshot.companies[0].close, 800);
});
