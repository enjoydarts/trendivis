import type { InsightsCompany } from '@trendivis/contracts';

export const screeningMetricFields = [
	'previousAdjustedClose',
	'average25',
	'priorAverage25',
	'averageVolume5',
	'priorAverageVolume25',
	'volumeRatio20',
	'return5d',
	'sma25Change5d',
	'trendCross5x25',
	'volatility20',
	'trendChanged',
	'benchmarkRelativeChange',
	'high52Week'
] as const;

export type ScreeningMetrics = Partial<
	Pick<InsightsCompany, (typeof screeningMetricFields)[number]>
>;
export type ScreeningMetricRevision = Record<string, ScreeningMetrics>;

export function mergeScreeningMetrics(
	company: InsightsCompany,
	revision: ScreeningMetrics | undefined
) {
	if (!revision) return company;
	const result = { ...company };
	const add = <Field extends keyof ScreeningMetrics>(field: Field) => {
		const value = revision[field];
		if (value == null || result[field] != null) return;
		if (field === 'trendChanged') {
			if (value !== 'up' && value !== 'down' && value !== 'none') return;
		} else if (field === 'trendCross5x25') {
			if (value !== 'up' && value !== 'down' && value !== 'none') return;
		} else {
			if (typeof value !== 'number' || !Number.isFinite(value)) return;
			if (
				field !== 'benchmarkRelativeChange' &&
				field !== 'return5d' &&
				field !== 'sma25Change5d' &&
				(value < 0 || (value === 0 && field !== 'volatility20'))
			)
				return;
			if (field === 'high52Week' && (company.close === null || value < company.close)) return;
		}
		result[field] = value;
	};
	for (const field of screeningMetricFields) add(field);
	return result;
}
