import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { calculateIndicators } from '../../packages/core/src/index.ts';
import {
	createJpFixtureProvider,
	createUsFixtureProvider,
	fixtureCalendar,
	normalizeV03Bars
} from '../../packages/providers/src/index.ts';

const [image, platform] = process.argv.slice(2);
if (!image || image.startsWith('-') || !/^linux\/(arm64|amd64)$/.test(platform ?? '')) {
	throw new Error('Usage: node check-parity.mjs <engine-image> <linux/arm64|linux/amd64>');
}

const sharedFeatures = {
	sma20: 'sma_20',
	sma50: 'sma_50',
	sma200: 'sma_200',
	ema12: 'ema_12',
	ema26: 'ema_26',
	ema50: 'ema_50',
	rsi14: 'rsi_14',
	macd: 'macd_line',
	macdSignal: 'macd_signal',
	macdHistogram: 'macd_hist',
	bbUpper: 'bb_upper',
	bbLower: 'bb_lower',
	bbBandwidth: 'bb_width',
	atr14: 'atr_14',
	adx14: 'adx_14',
	donchianHigh: 'donchian_high_20',
	donchianLow: 'donchian_low_20',
	rvol20: 'rvol_20'
};

const fixtures = [
	['US', createUsFixtureProvider],
	['JP', createJpFixtureProvider]
];
for (const [market, createProvider] of fixtures) {
	const provider = createProvider();
	const [instrument] = (await provider.instruments()).items;
	const sessions = fixtureCalendar(market);
	const latest = sessions.at(-1);
	const bars = await provider.bars(instrument, sessions[0].date, latest.date);
	const input = {
		as_of: latest.closesAt,
		calendar: sessions.map(({ date, closesAt }) => ({ date, closes_at: closesAt })),
		bars: normalizeV03Bars(instrument, bars)
	};
	const execution = spawnSync(
		'docker',
		['run', '--rm', '--platform', platform, '--network', 'none', '-i', image],
		{ input: JSON.stringify(input), encoding: 'utf8', timeout: 120_000, maxBuffer: 4_000_000 }
	);
	if (execution.error) throw execution.error;
	assert.equal(execution.status, 0, execution.stderr);
	const { snapshots, events } = JSON.parse(execution.stdout);
	const reference = calculateIndicators(bars);
	assert.equal(snapshots.length, reference.length);
	assert.ok(events.length > 0, market + ' fixture did not exercise event detection');

	let maximumError = 0;
	for (const [index, snapshot] of snapshots.entries()) {
		const expected = reference[index];
		assert.equal(snapshot.session, expected.session);
		for (const [current, candidate] of Object.entries(sharedFeatures)) {
			const expectedValue = expected[current];
			const actualValue = snapshot.features[candidate];
			const label = market + ' ' + snapshot.session + ' ' + candidate;
			if (expectedValue === null) {
				assert.equal(actualValue, null, label);
			} else {
				assert.ok(Number.isFinite(actualValue), label);
				const delta = Math.abs(expectedValue - actualValue);
				const tolerance = Math.max(
					1e-10,
					1e-9 * Math.max(Math.abs(expectedValue), Math.abs(actualValue))
				);
				assert.ok(delta <= tolerance, label + ' difference ' + delta);
				maximumError = Math.max(maximumError, delta);
			}
		}
	}
	process.stdout.write(
		`${market} · ${snapshots.length} snapshots · ${Object.keys(sharedFeatures).length} shared features · ${events.length} events · max absolute error ${maximumError}\n`
	);
}
