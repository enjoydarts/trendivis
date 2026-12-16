import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUsageSql, summarize } from './report-d1-usage.mjs';

test('SQL bounds a UTC interval, groups daily and monthly, and applies sample weights', () => {
	const sql = buildUsageSql({ from: '2026-12-01', until: '2027-01-01', workload: 'daily.us' });
	assert.match(sql, /_sample_interval\) AS rows_read/);
	assert.match(sql, /timestamp < toDateTime\('2027-01-01 00:00:00', 'Etc\/UTC'\)/);
	assert.match(sql, /GROUP BY day, workload, operation/);
	assert.match(sql, /blob1 = 'daily.us'/);
	assert.throws(() => buildUsageSql({ from: '2026-12-01', workload: "bad'filter" }));
	assert.throws(() => buildUsageSql({ from: 'bad' }));
	assert.throws(() => buildUsageSql({ from: '2026-12-01', until: '2026-11-01' }));
	assert.throws(() => buildUsageSql({ from: '2026-12-01', dataset: 'x; DROP TABLE y' }));
});

test('normalizes numeric strings and separates daily from calendar month totals', () => {
	const rows = [
		{
			day: '2026-12-31',
			month: '2026-12-01',
			rows_read: '1000000',
			rows_written: '200',
			duration_ms: '40',
			executions: '10',
			unknown_metadata: '0',
			missing_sample_weight: '0',
			workload: 'cron',
			operation: 'SELECT'
		},
		{
			day: '2027-01-01',
			month: '2027-01-01',
			rows_read: '3000000',
			rows_written: '100',
			duration_ms: '60',
			executions: '20',
			unknown_metadata: '2',
			missing_sample_weight: '0',
			workload: 'api',
			operation: 'UPDATE'
		}
	];
	const report = summarize(rows, {
		readPrice: 0.002,
		writePrice: 2,
		readAllowance: 2_000_000,
		writeAllowance: 100,
		readAlert: 2_000_000
	});
	assert.equal(report.monthly.length, 2);
	assert.ok(Math.abs(report.monthly[0].grossCostUsd - 0.0024) < 1e-12);
	assert.ok(Math.abs(report.monthly[1].allowanceCostUsd - 0.002) < 1e-12);
	assert.equal(report.daily[1].alert, true);
	assert.deepEqual(report.dayOverDay, { rowsReadChange: 2_000_000, rowsWrittenChange: -100 });
	assert.deepEqual(report.periodTotals, {
		rowsRead: 4_000_000,
		rowsWritten: 300,
		durationMs: 100,
		executions: 30
	});
	assert.deepEqual(report.unknownCoverage, { rows: 30, sampleWeightMissing: 0, metadata: 2 });
	assert.throws(() => summarize([{ day: '2026-12-01', rows_read: 'oops' }]));
});

test('groups operations within a month and does not infer growth across a gap', () => {
	const row = {
		workload: 'daily.us',
		operation: 'us.claim',
		rows_written: 1,
		executions: 1,
		duration_ms: 1,
		unknown_metadata: 0,
		missing_sample_weight: 0
	};
	const report = summarize([
		{ ...row, day: '2026-12-01', rows_read: 1 },
		{ ...row, day: '2026-12-03', rows_read: 999 }
	]);
	assert.equal(report.monthly[0].operations.length, 1);
	assert.equal(report.monthly[0].operations[0].grossCostUsd, 0.000003);
	assert.equal(report.dayOverDay, null);
	assert.equal(report.anomaly, false);
});
