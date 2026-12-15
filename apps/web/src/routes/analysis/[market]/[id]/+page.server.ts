import { error, fail, redirect } from '@sveltejs/kit';
import type { ChartPoint } from '@trendivis/contracts';
import { chartSeries } from '@trendivis/core';
import { FixtureBacktestStore } from '$lib/server/v03/backtest.ts';
import { workspaceFor } from '$lib/server/v03/http.ts';
import { ResearchError } from '$lib/server/v03/research.ts';
import { AnalysisRequestError, marketOf } from '$lib/server/v03/workspace.ts';
import type { Actions, PageServerLoad } from './$types';

function keepFixtureAnalysisInDemo(platform: App.Platform | undefined) {
	if (platform?.env.INSIGHTS_MODE === 'private') redirect(303, '/discover');
}

export const load: PageServerLoad = async ({ params, platform, url }) => {
	keepFixtureAnalysisInDemo(platform);
	const market = marketOf(params.market);
	const service = workspaceFor(platform);
	const requested = url.searchParams.get('run');
	const result = requested
		? await service.batch.getResult(requested)
		: await service.batch.getPublished(market);
	if (!result || result.run.market !== market || result.run.status !== 'complete')
		error(404, 'Analysis run not found');
	const { run } = result;
	const instrument = result.result.instruments.find(({ id }) => id === params.id);
	const analysis = result.result.analysis.instruments.find(
		({ instrument_id }) => instrument_id === params.id
	);
	if (!instrument || !analysis) error(404, 'Instrument not found in this run');
	const [{ fixture, features }, research, backtest] = await Promise.all([
		service.history(run.runKey),
		service.research.get(run.runKey, instrument.id),
		new FixtureBacktestStore(service).latest(run.runKey)
	]);
	const series =
		fixture.histories.find((history) => history.instrument.id === instrument.id)?.bars ?? [];
	const snapshots = new Map(
		features[instrument.id]?.map((point) => [point.session, point.features]) ?? []
	);
	const daily: ChartPoint[] = series
		.filter(
			({ session, availableAt }) =>
				session <= fixture.session && Date.parse(availableAt) <= Date.parse(fixture.asOf)
		)
		.map((bar) => {
			const point = snapshots.get(bar.session);
			return {
				session: bar.session,
				open: bar.open,
				high: bar.high,
				low: bar.low,
				close: bar.close,
				volume: bar.volume,
				sma20: point?.sma_20 ?? null,
				sma50: point?.sma_50 ?? null,
				sma200: point?.sma_200 ?? null,
				rsi14: point?.rsi_14 ?? null,
				macd: point?.macd_line ?? null,
				macdSignal: point?.macd_signal ?? null,
				macdHistogram: point?.macd_hist ?? null
			};
		});
	const evidence = Object.entries(analysis.snapshot?.features ?? {})
		.filter((entry): entry is [string, number] => entry[1] !== null && Number.isFinite(entry[1]))
		.map(([key, value]) => ({ id: `feature:${key}`, value }));
	return {
		market,
		run,
		instrument,
		analysis,
		evidence,
		research,
		daily,
		weekly: chartSeries(series, fixture.calendar, fixture.asOf, 'week'),
		events: result.result.analysis.events.filter(
			({ instrument_id }) => instrument_id === instrument.id
		),
		outcomes:
			backtest?.report.rows.filter(({ instrumentId }) => instrumentId === instrument.id) ?? []
	};
};

export const actions = {
	review: async ({ params, platform, request }) => {
		keepFixtureAnalysisInDemo(platform);
		const form = await request.formData();
		const run = form.get('run');
		if (typeof run !== 'string' || !run) return fail(422, { error: 'candidate_not_found' });
		try {
			await workspaceFor(platform).review(run, params.id);
			return { error: null };
		} catch (error) {
			if (error instanceof AnalysisRequestError || error instanceof ResearchError)
				return fail(error.status, { error: error.code });
			throw error;
		}
	}
} satisfies Actions;
