import type { AnalysisEvidence } from './result-validation.ts';
import { marketAnalysisInsights } from '../../insights/market-analysis-insights.ts';

export type ApprovedInsight = {
	id: string;
	indicator: string;
	fact: string;
	interpretation: string;
	evidenceKeys: string[];
	educationKey: string | null;
	section?:
		| 'short_term'
		| 'medium_term'
		| 'long_term'
		| 'momentum'
		| 'trend_strength'
		| 'overheating'
		| 'volatility'
		| 'volume_activity'
		| 'relative_strength';
	status?: string;
	direction?: 'up' | 'down';
};

type Definition = Omit<ApprovedInsight, 'evidenceKeys'>;

const definitions: Record<string, { positive: Definition; negative?: Definition }> = {
	sma20DeviationPct: {
		positive: {
			id: 'short-price',
			indicator: '株価と短期の平均',
			section: 'short_term',
			status: 'above_average',
			direction: 'up',
			fact: '終値は短期の平均を上回っています。',
			interpretation: '直近の価格が短期の平均より高い状態です。',
			educationKey: 'sma'
		},
		negative: {
			id: 'short-price',
			indicator: '株価と短期の平均',
			section: 'short_term',
			status: 'below_average',
			direction: 'down',
			fact: '終値は短期の平均を下回っています。',
			interpretation: '直近の価格が短期の平均より低い状態です。',
			educationKey: 'sma'
		}
	},
	sma50DeviationPct: {
		positive: {
			id: 'medium-price',
			indicator: '株価と中期の平均',
			section: 'medium_term',
			status: 'above_average',
			direction: 'up',
			fact: '終値は中期の平均を上回っています。',
			interpretation: '直近の価格が中期の平均より高い状態です。',
			educationKey: 'sma'
		},
		negative: {
			id: 'medium-price',
			indicator: '株価と中期の平均',
			section: 'medium_term',
			status: 'below_average',
			direction: 'down',
			fact: '終値は中期の平均を下回っています。',
			interpretation: '直近の価格が中期の平均より低い状態です。',
			educationKey: 'sma'
		}
	},
	sma200DeviationPct: {
		positive: {
			id: 'long-price',
			indicator: '株価と長期の平均',
			section: 'long_term',
			status: 'above_average',
			direction: 'up',
			fact: '終値は長期の平均を上回っています。',
			interpretation: '直近の価格が長期の平均より高い状態です。',
			educationKey: 'sma'
		},
		negative: {
			id: 'long-price',
			indicator: '株価と長期の平均',
			section: 'long_term',
			status: 'below_average',
			direction: 'down',
			fact: '終値は長期の平均を下回っています。',
			interpretation: '直近の価格が長期の平均より低い状態です。',
			educationKey: 'sma'
		}
	},
	roc5Pct: {
		positive: {
			id: 'short-momentum',
			indicator: '短期の値動き',
			section: 'momentum',
			status: 'bullish',
			direction: 'up',
			fact: '短期の値動きは上向きです。',
			interpretation: '直近の終値は比較の起点より高い位置にあります。',
			educationKey: null
		},
		negative: {
			id: 'short-momentum',
			indicator: '短期の値動き',
			section: 'momentum',
			status: 'bearish',
			direction: 'down',
			fact: '短期の値動きは下向きです。',
			interpretation: '直近の終値は比較の起点より低い位置にあります。',
			educationKey: null
		}
	},
	roc20Pct: {
		positive: {
			id: 'medium-momentum',
			indicator: '中期の値動き',
			section: 'momentum',
			status: 'bullish',
			direction: 'up',
			fact: '中期の値動きは上向きです。',
			interpretation: '期間全体の終値を比べると、直近の終値が高い位置にあります。',
			educationKey: null
		},
		negative: {
			id: 'medium-momentum',
			indicator: '中期の値動き',
			section: 'momentum',
			status: 'bearish',
			direction: 'down',
			fact: '中期の値動きは下向きです。',
			interpretation: '期間全体の終値を比べると、直近の終値が低い位置にあります。',
			educationKey: null
		}
	},
	macdHistogram: {
		positive: {
			id: 'macd',
			indicator: 'MACD',
			section: 'momentum',
			status: 'bullish',
			direction: 'up',
			fact: 'MACDはシグナル線を上回っています。',
			interpretation: '二本の線の位置関係から、直近の勢いが上向きの状態です。',
			educationKey: 'macd'
		},
		negative: {
			id: 'macd',
			indicator: 'MACD',
			section: 'momentum',
			status: 'bearish',
			direction: 'down',
			fact: 'MACDはシグナル線を下回っています。',
			interpretation: '二本の線の位置関係から、直近の勢いが下向きの状態です。',
			educationKey: 'macd'
		}
	},
	benchmark_relative_20: {
		positive: {
			id: 'benchmark',
			indicator: '市場との比較',
			section: 'relative_strength',
			status: 'bullish',
			direction: 'up',
			fact: '同じ期間では市場全体を上回っています。',
			interpretation: '対象銘柄の値動きが、比較対象の指数より強い状態です。',
			educationKey: 'relative-strength'
		},
		negative: {
			id: 'benchmark',
			indicator: '市場との比較',
			section: 'relative_strength',
			status: 'bearish',
			direction: 'down',
			fact: '同じ期間では市場全体を下回っています。',
			interpretation: '対象銘柄の値動きが、比較対象の指数より弱い状態です。',
			educationKey: 'relative-strength'
		}
	}
};

function hasValue(value: unknown): value is AnalysisEvidence & { value: number } {
	return (
		!!value &&
		typeof value === 'object' &&
		'value' in value &&
		typeof value.value === 'number' &&
		Number.isFinite(value.value)
	);
}

function fromMetric(
	evidence: Record<string, AnalysisEvidence>,
	key: string,
	prefix: string
): ApprovedInsight | null {
	const item = evidence[prefix + key];
	if (!hasValue(item)) return null;
	const choices = definitions[key];
	if (!choices || item.value === 0) return null;
	const definition = item.value < 0 ? choices.negative : choices.positive;
	if (!definition) return null;
	return { ...definition, id: prefix + definition.id, evidenceKeys: [prefix + key] };
}

function forSubject(evidence: Record<string, AnalysisEvidence>, prefix: string): ApprovedInsight[] {
	const result: ApprovedInsight[] = [];
	for (const key of Object.keys(definitions)) {
		const candidate = fromMetric(evidence, key, prefix);
		if (candidate) result.push(candidate);
	}

	const rsi = evidence[prefix + 'rsi14'];
	if (hasValue(rsi) && (rsi.value >= 70 || rsi.value <= 30)) {
		result.push({
			id: prefix + 'rsi14',
			indicator: 'RSI',
			section: 'overheating',
			status: rsi.value >= 70 ? 'elevated' : 'low',
			fact: rsi.value >= 70 ? 'RSIは高めの範囲です。' : 'RSIは低めの範囲です。',
			interpretation:
				rsi.value >= 70
					? '最近の上げ幅が大きかった状態です。この指標だけで反転は分かりません。'
					: '最近の下げ幅が大きかった状態です。この指標だけで反転は分かりません。',
			evidenceKeys: [prefix + 'rsi14'],
			educationKey: 'rsi14'
		});
	}
	if (hasValue(rsi) && rsi.value > 30 && rsi.value < 70) {
		result.push({
			id: prefix + 'rsi14',
			indicator: 'RSI',
			section: 'momentum',
			status: 'normal',
			fact: 'RSIは中間の範囲です。',
			interpretation: '上げ下げの勢いは、一般的な高水準・低水準の目安の間にあります。',
			evidenceKeys: [prefix + 'rsi14'],
			educationKey: 'rsi14'
		});
	}

	const adx = evidence[prefix + 'adx14'];
	if (hasValue(adx) && (adx.value >= 25 || adx.value < 20)) {
		const strong = adx.value >= 25;
		result.push({
			id: prefix + 'adx14',
			indicator: 'トレンドの強さ',
			section: 'trend_strength',
			status: strong ? 'elevated' : 'low',
			fact: strong ? '値動きに方向感が見られます。' : '値動きの方向感は強くありません。',
			interpretation: 'ADXは方向の強さを示します。上昇・下落の方向は別の指標で確認します。',
			evidenceKeys: [prefix + 'adx14'],
			educationKey: 'adx14'
		});
	}

	const volume = evidence[prefix + 'rvol20'];
	if (hasValue(volume) && (volume.value >= 1.5 || volume.value <= 0.7)) {
		const high = volume.value >= 1.5;
		result.push({
			id: prefix + 'rvol20',
			indicator: '出来高',
			section: 'volume_activity',
			status: high ? 'above_average' : 'below_average',
			fact: high ? '出来高は普段より増えています。' : '出来高は普段より少ない状態です。',
			interpretation:
				'最近の取引量を通常の水準と比べた結果です。出来高だけでは値動きの方向は分かりません。',
			evidenceKeys: [prefix + 'rvol20'],
			educationKey: 'volume'
		});
	}

	const volatility = evidence[prefix + 'volatility20dPct'];
	if (hasValue(volatility)) {
		result.push({
			id: prefix + 'volatility20dPct',
			indicator: '値動きの幅',
			section: 'volatility',
			status: 'unknown',
			fact: '過去の値動きから変動幅を確認できます。',
			interpretation: 'この指標は値動きの大きさを示します。上昇・下落の方向とは別の情報です。',
			evidenceKeys: [prefix + 'volatility20dPct'],
			educationKey: 'volatility'
		});
	}
	if (result.length === 0) {
		const key = prefix + 'close';
		if (hasValue(evidence[key]))
			result.push({
				id: prefix + 'close',
				indicator: '終値',
				section: 'short_term',
				status: 'unknown',
				fact: '確定した終値を確認できます。',
				interpretation: '価格チャートで、ほかの期間の値動きとあわせて確認できます。',
				evidenceKeys: [key],
				educationKey: 'candles'
			});
	}
	return result;
}

export function approvedInsights(evidence: Record<string, AnalysisEvidence>): ApprovedInsight[] {
	const prefixes = [
		...new Set(
			Object.keys(evidence).flatMap((key) => {
				const match =
					/^(subject_\d+_)?(?:close|sma20DeviationPct|sma50DeviationPct|sma200DeviationPct|roc5Pct|roc20Pct|rsi14|macdHistogram|adx14|rvol20|volatility20dPct|benchmark_relative_20)$/.exec(
						key
					);
				return match ? [match[1] ?? ''] : [];
			})
		)
	];
	const insights = prefixes.flatMap((prefix) => forSubject(evidence, prefix));
	insights.push(...marketAnalysisInsights(evidence));

	if (insights.length === 0) {
		const key = Object.keys(evidence).find((candidate) => hasValue(evidence[candidate]));
		if (key)
			insights.push({
				id: 'available-data',
				indicator: '保存済みデータ',
				fact: '分析に使える確定値を確認できます。',
				interpretation: 'この値をチャートや指標とあわせて確認できます。',
				evidenceKeys: [key],
				educationKey: null
			});
	}
	return insights;
}
