import { Buffer } from 'node:buffer';
import process from 'node:process';
import { parseArgs } from 'node:util';
import type { FeatureSnapshot, NormalizedBar, Session } from '@trendivis/contracts';
import { finalizeV03Market, prepareV03MarketChunk, type V03MarketChunk } from '@trendivis/core';
import { exchangeSessions } from '@trendivis/providers';

const { values } = parseArgs({
	options: {
		instruments: { type: 'string', default: '100' },
		'chunk-size': { type: 'string', default: '100' }
	}
});
const count = Number(values.instruments);
const chunkSize = Number(values['chunk-size']);
if (![count, chunkSize].every((value) => Number.isSafeInteger(value) && value > 0)) {
	throw new Error('Use positive integers for --instruments and --chunk-size');
}

const session = '2026-08-20';
const calendar = exchangeSessions('JP', '2025-01-01', session)?.slice(-301);
if (calendar?.length !== 301) throw new Error('The synthetic benchmark needs 301 trading sessions');
const sessions = calendar.map(({ date }) => date);
const asOf = `${session}T16:00:00.000Z`;
const baseFeatures = {
	sma_25: 101,
	sma_50: 99,
	sma_75: 100,
	sma_200: 90,
	adx_14: 25,
	di_plus_14: 30,
	di_minus_14: 20,
	rvol_20: 1.5,
	roc_5: 3,
	roc_20: 3,
	return_20_pct: 3,
	return_60_pct: 5,
	obv: 0,
	mfi_14: 70,
	rsi_14: 65,
	atr_pct: 4,
	macd_hist: 2,
	donchian_high_20: 109,
	donchian_low_20: 95,
	relative_strength_20: 2,
	relative_strength_60: 4,
	bb_width: 0.15,
	bb_upper: 150,
	bb_lower: 50
};
const validity = Object.fromEntries(Object.keys(baseFeatures).map((key) => [key, true]));

function syntheticInstrument(index: number, days: readonly Session[]) {
	const id = `synthetic:JP:${index}`;
	const bars: NormalizedBar[] = days.map(({ date, closesAt }, day) => {
		const close = day === days.length - 1 && index % 3 === 0 ? 110 : 100;
		return {
			instrument_id: id,
			market: 'JP',
			provider: 'synthetic',
			currency: 'JPY',
			session: date,
			revision: `bar-${day}`,
			available_at: closesAt,
			adjustment_policy: 'split_adjusted',
			open: 100,
			close,
			high: 112,
			low: 100,
			volume: 1_000_000,
			close_raw: close * 10,
			volume_raw: 100_000,
			quality_flags: ['verified_price_adjustment']
		};
	});
	const snapshots: FeatureSnapshot[] = bars.map((bar, day) => ({
		instrument_id: id,
		market: 'JP',
		session: bar.session,
		available_at: bar.available_at,
		feature_version: 'synthetic-v03-measurement',
		price_basis: 'split_adjusted',
		input_revision: `synthetic-${day}`,
		features: {
			...baseFeatures,
			obv: day * 100,
			return_20_pct: (index * 13 + day) % 41,
			return_60_pct: (index * 17 + day) % 43,
			relative_strength_20: (index * 19 + day) % 29
		},
		validity,
		unavailable_reasons: {},
		quality_flags: []
	}));
	return { bars, snapshots };
}

const prepareStart = performance.now();
const cpuStart = process.cpuUsage();
let packedBytes = 0;
let maxChunkBytes = 0;
const chunks: V03MarketChunk[] = [];
for (let start = 0; start < count; start += chunkSize) {
	const instruments = Array.from({ length: Math.min(chunkSize, count - start) }, (_, offset) =>
		syntheticInstrument(start + offset, calendar)
	);
	const chunk = prepareV03MarketChunk({ market: 'JP', session, asOf, sessions, instruments });
	const data = JSON.stringify(chunk);
	const bytes = Buffer.byteLength(data);
	packedBytes += bytes;
	maxChunkBytes = Math.max(maxChunkBytes, bytes);
	chunks.push(JSON.parse(data) as V03MarketChunk);
}
const finalizeStart = performance.now();
const result = finalizeV03Market(chunks);
const finished = performance.now();
const cpu = process.cpuUsage(cpuStart);
if (result.instruments.length !== count) throw new Error('Ranking omitted synthetic instruments');

process.stdout.write(
	`${JSON.stringify({
		runtime: process.version,
		platform: process.platform,
		arch: process.arch,
		instruments: count,
		sessions: sessions.length,
		chunks: chunks.length,
		candidates: result.rankings.length,
		prepareMs: Math.round(finalizeStart - prepareStart),
		finalizeMs: Math.round(finished - finalizeStart),
		cpuMs: Math.round((cpu.user + cpu.system) / 1000),
		packedBytes,
		maxChunkBytes,
		peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024)
	})}\n`
);
