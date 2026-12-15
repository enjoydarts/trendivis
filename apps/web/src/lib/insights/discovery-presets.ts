import type { InsightsCompany } from '@trendivis/contracts';

export const discoveryPresets = {
	uptrend: {
		name: '上昇基調',
		description: '終値が25日平均より上にあり、25日平均も5取引日で上昇している銘柄。',
		condition: '終値 > 25日平均（SMA25）、かつ SMA25の5日変化 > 0%'
	},
	drop: {
		name: '直近で大きく下落',
		description: '直近5取引日の終値が5%以上下がった銘柄。',
		condition: '5日騰落率 ≤ −5%'
	},
	momentum: {
		name: '上昇の勢いが強まった',
		description:
			'MACDヒストグラムが正で、5日前より増加した銘柄。保存済みデータが揃っていないため現在は利用できません。',
		condition: 'MACDヒストグラム > 0、かつ5日前より増加'
	},
	volume: {
		name: '出来高が増加',
		description: '当日の出来高が直前20取引日の平均の2倍以上ある銘柄。',
		condition: '当日出来高 ÷ 直前20日平均出来高 ≥ 2'
	},
	nearHigh52Week: {
		name: '52週高値に近い',
		description:
			'最新終値が52週の最高値の5%以内にある銘柄。OHLC高値が保存されていない範囲では利用できません。',
		condition: '終値 ÷ 52週高値 ≥ 0.95'
	},
	lowVolatility: {
		name: '値動きが比較的小さい',
		description: '同じ市場の対象銘柄の中で、年率換算した20日変動率が下位25%に入る銘柄。',
		condition: '同市場のHV20分布の第1四分位以下'
	},
	trendChange: {
		name: 'トレンドに変化',
		description: 'SMA5とSMA25が直近5取引日の間に交差した銘柄。',
		condition: 'SMA5とSMA25のクロスが直近5営業日'
	},
	benchmark: {
		name: '市場平均より強い',
		description:
			'20取引日の騰落率がベンチマークを3ポイント以上上回る銘柄。必要な系列が未保存のため現在は利用できません。',
		condition: '銘柄の20日騰落率 − ベンチマークの20日騰落率 ≥ 3ポイント'
	}
} as const;

export type DiscoveryPreset = keyof typeof discoveryPresets;

function percent(value: number) {
	return `${(value * 100).toFixed(2)}%`;
}

export function discoveryChange(company: InsightsCompany): number | null {
	if (
		company.close === null ||
		company.previousAdjustedClose === null ||
		company.previousAdjustedClose <= 0
	)
		return null;
	return company.close / company.previousAdjustedClose - 1;
}

export function discoveryFiveDayChange(company: InsightsCompany): number | null {
	if (company.return5d != null && Number.isFinite(company.return5d)) return company.return5d;
	const points = company.chart.slice(-6);
	if (
		points.length !== 6 ||
		points.some(({ close }) => close === null || !Number.isFinite(close) || close <= 0)
	)
		return null;
	return points[5]!.close! / points[0]!.close! - 1;
}

export function discoveryReason(
	company: InsightsCompany,
	preset: DiscoveryPreset,
	options: { lowVolatilityThreshold?: number | null } = {}
): string | null {
	switch (preset) {
		case 'uptrend': {
			const smaChange =
				company.sma25Change5d ??
				(company.average25 != null && company.priorAverage25 != null && company.priorAverage25 > 0
					? company.average25 / company.priorAverage25 - 1
					: null);
			if (company.close === null || company.average25 === null || smaChange == null) return null;
			return company.close > company.average25 && smaChange > 0
				? `終値 ${company.close.toFixed(2)} が25日平均（SMA25）${company.average25.toFixed(2)}を上回り、SMA25は5日で${percent(smaChange)}上昇`
				: null;
		}
		case 'drop': {
			const fiveDayChange = discoveryFiveDayChange(company);
			return fiveDayChange != null && fiveDayChange <= -0.05
				? `5日騰落率 ${(fiveDayChange * 100).toFixed(2)}%`
				: null;
		}
		case 'momentum':
			return null;
		case 'volume': {
			const ratio = company.volumeRatio20;
			return ratio != null && Number.isFinite(ratio) && ratio >= 2
				? `当日の出来高は直前20日平均の${ratio.toFixed(2)}倍`
				: null;
		}
		case 'lowVolatility':
			return company.volatility20 != null &&
				Number.isFinite(company.volatility20) &&
				options.lowVolatilityThreshold != null &&
				company.volatility20 <= options.lowVolatilityThreshold
				? `HV20 ${percent(company.volatility20)}（同市場の下位25%、境界 ${percent(options.lowVolatilityThreshold)}）`
				: null;
		case 'trendChange':
			return company.trendCross5x25 === 'up'
				? 'SMA5がSMA25を上抜け'
				: company.trendCross5x25 === 'down'
					? 'SMA5がSMA25を下抜け'
					: null;
		case 'benchmark':
			return null;
		case 'nearHigh52Week':
			return null;
	}
}

export function filterDiscoveryCompanies(companies: InsightsCompany[], preset: DiscoveryPreset) {
	const volatilities = companies
		.map(({ volatility20 }) => volatility20)
		.filter((value): value is number => value != null && Number.isFinite(value) && value >= 0)
		.sort((a, b) => a - b);
	const threshold = volatilities.length
		? volatilities[Math.floor((volatilities.length - 1) * 0.25)]!
		: null;
	const sortValue = (company: InsightsCompany) => {
		switch (preset) {
			case 'drop':
				return discoveryFiveDayChange(company) ?? Infinity;
			case 'volume':
				return -(company.volumeRatio20 ?? -Infinity);
			case 'lowVolatility':
				return company.volatility20 ?? Infinity;
			case 'uptrend': {
				const change =
					company.sma25Change5d ??
					(company.average25 != null && company.priorAverage25 != null && company.priorAverage25 > 0
						? company.average25 / company.priorAverage25 - 1
						: 0);
				return -change;
			}
			default:
				return -(discoveryChange(company) ?? -Infinity);
		}
	};
	return companies
		.flatMap((company) => {
			const reason = discoveryReason(company, preset, { lowVolatilityThreshold: threshold });
			return reason ? [{ company, reason }] : [];
		})
		.sort((a, b) => sortValue(a.company) - sortValue(b.company));
}
