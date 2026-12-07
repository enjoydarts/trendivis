import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import type { MarketAnalysisInput } from '../../apps/web/src/lib/server/market-analysis-input.ts';
import { MarketSplitStore } from '../../apps/web/src/lib/server/market-split-store.ts';
import {
	privateAnalysisRun,
	privateAnalysisRuns,
	privateAnalysisWorker
} from '../../apps/web/src/lib/server/v03/private-http.ts';
import { utcInstant } from '../../apps/web/src/lib/server/v03/private-research-report.ts';
import type { PrivateAnalysisPublication } from '../../apps/web/src/lib/server/v03/private-workspace.ts';
import {
	calculateLocalAnalysis,
	resolveLocalAnalysisImage
} from '../../scripts/analysis-local-compute.ts';
import {
	seedUsAnalysisHistory,
	usAnalysisBenchmark,
	usAnalysisSession,
	usAnalysisStock
} from '../fixtures/private-us-analysis.ts';

const image = process.env.TRENDIVIS_ARCHIVED_REPLAY_TEST_IMAGE;
const origin = new URL('https://synthetic-trendivis.invalid');
const ownerPath = '/api/v1/private-analysis/runs';

test('queues a stored US stock with confirmed splits and SOX for the offline worker', async (t) => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {};',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	t.after(() => runtime.dispose());
	const env = await runtime.getBindings<{ DB: D1Database; HISTORY: R2Bucket }>();
	for (const name of [
		'002_analysis_batch',
		'010_market_import',
		'012_market_watchlist',
		'013_market_split_observations',
		'014_market_daily_scans',
		'015_market_history_archives',
		'016_market_jquants_pages',
		'018_market_jquants_symbol_index',
		'019_market_combined_history',
		'020_analysis_source',
		'021_analysis_scope',
		'046_market_split_coverage',
		'056_private_analysis_artifact_intents'
	]) {
		const sql = await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
		await env.DB.batch(
			(name === '056_private_analysis_artifact_intents'
				? sql.trim().split(/\n\s*\n/)
				: sql.split(';')
			)
				.filter((statement) => statement.trim())
				.map((statement) => env.DB.prepare(statement))
		);
	}
	const { windows, splitAt } = await seedUsAnalysisHistory(env);
	function event(
		path: string,
		body?: Record<string, unknown>,
		params: Record<string, string> = {},
		worker = false
	) {
		const url = new URL(path, origin);
		return {
			url,
			request: new Request(
				url,
				body === undefined
					? undefined
					: {
							method: 'POST',
							headers: { 'content-type': 'application/json', origin: origin.origin },
							body: JSON.stringify(body)
						}
			),
			params,
			locals: {
				authOrigin: origin,
				passkeySession: worker ? null : { tokenHash: 'synthetic-us-owner', issuedAt: Date.now() },
				privateAnalysisWorker: worker
			},
			platform: { env }
		};
	}
	const queue = () =>
		privateAnalysisRuns(
			event(ownerPath, {
				instrumentId: usAnalysisStock.id,
				session: usAnalysisSession,
				benchmarkId: usAnalysisBenchmark.id
			})
		);
	const unverified = await queue();
	assert.equal(unverified.status, 409);
	assert.match(JSON.stringify(await unverified.json()), /adjustment_unverified/);

	const splits = new MarketSplitStore(env.DB);
	const now = new Date().toISOString();
	const coverage = await splits.analysisCoverage(usAnalysisStock.id, windows, now);
	assert.ok(coverage);
	assert.equal(coverage.confirmedAt, null);
	assert.equal(
		await splits.confirmAnalysisCoverage(
			usAnalysisStock.id,
			windows,
			now,
			coverage.observationOrder
		),
		true
	);

	const queued = await queue();
	assert.equal(queued.status, 202, queued.ok ? undefined : await queued.text());
	const { runKey, market, inputCutoffAt } = (await queued.json()) as {
		runKey: string;
		market: string;
		inputCutoffAt: string;
	};
	assert.equal(market, 'US');
	assert.match(runKey, /^[0-9a-f]{64}$/);
	const worker = (action: string, body: Record<string, unknown>) =>
		privateAnalysisWorker(
			event(
				`/api/v1/private-analysis/worker/${runKey}/${action}`,
				body,
				{ run: runKey, action },
				true
			)
		);
	const claim = await worker('claim', {});
	assert.equal(claim.status, 200);
	const { leaseToken } = (await claim.json()) as { leaseToken: string };
	const wireResponse = await worker('input', { leaseToken });
	assert.equal(wireResponse.status, 200);
	const { input, manifestHash } = (await wireResponse.json()) as {
		input: MarketAnalysisInput;
		manifestHash: string;
	};
	assert.equal(utcInstant(input.as_of), inputCutoffAt);
	assert.equal(input.calendar.length, 301);
	const bars = input.instruments[0].bars;
	assert.equal(bars[0].close, 100);
	assert.equal(bars[0].close_raw, 200);
	assert.equal(bars[splitAt].close, bars[splitAt].close_raw);
	assert.ok(bars.every((row) => row.volume === null && row.volume_raw === null));
	assert.equal(input.benchmark_bars?.[0]?.instrument_id, usAnalysisBenchmark.id);
	assert.equal(input.benchmark_bars?.[0]?.volume, null);

	await t.test(
		'publishes real offline Python price features and leaves volume scoring excluded',
		{ skip: !image },
		async () => {
			assert.ok(image);
			const output = await calculateLocalAnalysis(input, await resolveLocalAnalysisImage(image));
			assert.ok(output && typeof output === 'object');
			const finish = await worker('finish', { ...output, manifestHash, leaseToken });
			assert.equal(finish.status, 200, finish.ok ? undefined : await finish.text());
			const resultResponse = await privateAnalysisRun(
				event(`${ownerPath}/${runKey}`, undefined, { run: runKey })
			);
			assert.equal(resultResponse.status, 200);
			const { run, result } = (await resultResponse.json()) as {
				run: { status: string; market: string };
				result: PrivateAnalysisPublication;
			};
			assert.deepEqual(
				{ status: run.status, market: run.market },
				{ status: 'complete', market: 'US' }
			);
			assert.equal(result.benchmark?.id, usAnalysisBenchmark.id);
			const [computed] = result.analysis.instruments;
			assert.equal(computed.snapshot?.market, 'US');
			assert.ok(Number.isFinite(computed.snapshot?.features.sma_20));
			assert.ok(Number.isFinite(computed.snapshot?.features.relative_strength_20));
			assert.equal(computed.snapshot?.features.rvol_20, null);
			assert.deepEqual(computed.eligibility, {
				status: 'excluded',
				reason: 'volume_unavailable',
				median_turnover: null
			});
			assert.deepEqual(result.analysis.rankings, []);
			assert.deepEqual(result.analysis.events, []);
		}
	);
});
