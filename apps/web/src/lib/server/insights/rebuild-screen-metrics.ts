import type { InsightsCompany } from '@trendivis/contracts';
import { insightsPriceWindow } from '@trendivis/core';
import { dailyScreenMetrics } from './daily-screen-metrics.ts';
import { screeningMetricFields, type ScreeningMetrics } from './screen-metric-revision.ts';

export type ArchivedScreeningInput = {
	high52Week: number | null;
	latestClose: number | null;
	recentVolumes: readonly (number | null)[];
	recentCloses: readonly (number | null)[];
};

export function rebuiltCompanyMetrics(
	company: InsightsCompany,
	session: string,
	expectedSessions: readonly string[],
	benchmarkChange: number | null | undefined,
	input?: ArchivedScreeningInput
): ScreeningMetrics {
	if (expectedSessions.at(-1) !== session) return {};
	const closes = new Map(company.chart.map(({ date, close }) => [date, close]));
	const originalChart = expectedSessions
		.slice(-30)
		.map((date) => ({ date, close: closes.get(date) ?? null }));
	const recentCloses = input?.recentCloses.slice(-originalChart.length);
	const matchingSource =
		company.close !== null &&
		input?.latestClose === company.close &&
		recentCloses &&
		recentCloses.length === originalChart.length &&
		originalChart.every(({ close }, index) => {
			const archived = recentCloses[index];
			return close == null || (archived != null && Math.abs(close - archived) <= close * 1e-10);
		});
	const chart = matchingSource
		? originalChart.map(({ date }, index) => ({ date, close: recentCloses[index] ?? null }))
		: originalChart;
	const priceWindow = insightsPriceWindow(chart);
	const values = {
		...priceWindow,
		...dailyScreenMetrics(
			chart,
			matchingSource ? input.recentVolumes : [],
			benchmarkChange,
			priceWindow.previousAdjustedClose
		),
		high52Week: matchingSource ? input.high52Week : null
	};

	// The separate revision only fills unavailable values on the immutable publication.
	const revision: ScreeningMetrics = {};
	const add = <Field extends keyof ScreeningMetrics>(field: Field) => {
		if (company[field] == null && values[field] != null) revision[field] = values[field];
	};
	for (const field of screeningMetricFields) add(field);
	return revision;
}
