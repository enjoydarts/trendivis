import assert from 'node:assert/strict';
import type { Bar, Instrument } from '@trendivis/contracts';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { MarketImportStore } from '../../apps/web/src/lib/server/market-import-store.ts';
import { MarketSplitStore } from '../../apps/web/src/lib/server/market-split-store.ts';

export const usAnalysisSession = '2026-11-27';
export const usAnalysisStock: Instrument = {
	id: 'eodhd:US:TSTX',
	provider: 'eodhd',
	symbol: 'TSTX',
	name: 'Synthetic US Analysis',
	market: 'US',
	mic: 'XNAS',
	currency: 'USD',
	timezone: 'America/New_York',
	asset: 'stock'
};
export const usAnalysisBenchmark: Instrument = {
	...usAnalysisStock,
	id: 'eodhd:INDX:SOX',
	symbol: 'SOX.INDX',
	name: 'PHLX Semiconductor',
	mic: 'XXXX',
	asset: 'index'
};

export async function seedUsAnalysisHistory({
	DB,
	HISTORY
}: {
	DB: D1Database;
	HISTORY: R2Bucket;
}) {
	const schedule = exchangeSessions(
		'US',
		exchangeCalendarCoverage('US').from,
		usAnalysisSession
	)?.slice(-301);
	assert.equal(schedule?.length, 301);
	assert.ok(schedule);
	const windows = {
		from: schedule[0].date,
		to: usAnalysisSession,
		notBefore: '2026-11-27T21:00:00.000Z'
	};
	assert.equal(schedule.at(-1)?.closesAt, '2026-11-27T18:00:00.000Z');
	const splitAt = schedule.length - 43;
	const store = new MarketImportStore(DB, HISTORY);
	for (const instrument of [usAnalysisStock, usAnalysisBenchmark]) {
		const index = instrument.asset === 'index';
		const observedAt = index ? '2026-11-28T12:30:00.000Z' : '2026-11-27T21:30:00.000Z';
		const bars: Bar[] = schedule.map(({ date }, position) => {
			const rawScale = !index && position < splitAt ? 2 : 1;
			const close = index
				? 5_000 + position
				: (100 + position / 8 + Math.sin(position / 3)) * rawScale;
			return {
				session: date,
				open: close - rawScale,
				high: close + 2 * rawScale,
				low: close - 2 * rawScale,
				close,
				volume: index ? null : 650_000 + position,
				volumeBasis: index ? undefined : 'split_adjusted',
				adjustedClose: index ? null : close * 0.87,
				availableAt: observedAt,
				basis: 'raw',
				revision: `synthetic-us-analysis:${instrument.id}:${date}`
			};
		});
		await store.save({
			instrument,
			bars,
			from: windows.from,
			to: windows.to,
			requests: 0,
			observedAt
		});
	}
	await new MarketSplitStore(DB).save({
		instrumentId: usAnalysisStock.id,
		from: windows.from,
		to: windows.to,
		events: [{ session: schedule[splitAt].date, priceFactor: 0.5 }],
		observedAt: '2026-11-27T21:45:00.000Z',
		requests: 1
	});
	return { windows, splitAt };
}
