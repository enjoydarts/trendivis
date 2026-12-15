/** A stored aggregate value used to build a market or sector analysis candidate. */
export type MarketAnalysisEvidence = Record<string, { value?: unknown }>;

/** Shape consumed by the approved insight selector and the analysis UI. */
export type MarketAnalysisInsight = {
	id: string;
	indicator: string;
	fact: string;
	interpretation: string;
	evidenceKeys: string[];
	educationKey: string | null;
	direction?: 'up' | 'down';
};

function value(evidence: MarketAnalysisEvidence, key: string): number | null {
	const raw = evidence[key]?.value;
	return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/**
 * Build deterministic, domain-specific observations from stored market/sector aggregates.
 * Facts intentionally contain no numeric prose; the UI renders the referenced evidence values.
 */
export function marketAnalysisInsights(evidence: MarketAnalysisEvidence): MarketAnalysisInsight[] {
	const result: MarketAnalysisInsight[] = [];
	const advancers = value(evidence, 'advancers');
	const decliners = value(evidence, 'decliners');
	const unchanged = value(evidence, 'unchanged');
	const comparable = value(evidence, 'comparable_count');

	if (
		advancers !== null &&
		decliners !== null &&
		unchanged !== null &&
		comparable !== null &&
		comparable > 0
	) {
		const status =
			advancers > decliners ? 'bullish' : advancers < decliners ? 'bearish' : 'neutral';
		result.push({
			id: 'market-breadth',
			indicator: '市場の広がり',
			direction: status === 'bullish' ? 'up' : status === 'bearish' ? 'down' : undefined,
			fact:
				status === 'bullish'
					? '比較できた銘柄では上昇が下落を上回りました。'
					: status === 'bearish'
						? '比較できた銘柄では下落が上昇を上回りました。'
						: '比較できた銘柄では上昇と下落が同数でした。',
			interpretation: '上昇・下落・横ばいの銘柄数から、市場内で値上がりが広がったかを見ています。',
			evidenceKeys: [
				'advancers',
				'decliners',
				'unchanged',
				...(value(evidence, 'advance_share') !== null ? ['advance_share'] : [])
			],
			educationKey: null
		});
	}

	const average = value(evidence, 'equal_weight_daily');
	const median = value(evidence, 'median_daily_change');
	if (average !== null && comparable !== null && comparable > 0) {
		const status = average > 0 ? 'bullish' : average < 0 ? 'bearish' : 'neutral';
		result.push({
			id: 'market-equal-weight-daily',
			indicator: '銘柄ごとの前日比平均',
			direction: status === 'bullish' ? 'up' : status === 'bearish' ? 'down' : undefined,
			fact:
				status === 'bullish'
					? '比較できた銘柄の前日比平均はプラスでした。'
					: status === 'bearish'
						? '比較できた銘柄の前日比平均はマイナスでした。'
						: '比較できた銘柄の前日比平均はゼロでした。',
			interpretation:
				'各銘柄を同じ重みで扱った一日分の平均変化です。市場全体の時価総額加重の動きとは異なります。',
			evidenceKeys: ['equal_weight_daily', 'comparable_count'],
			educationKey: null
		});
	}
	if (median !== null && comparable !== null && comparable > 0) {
		const status = median > 0 ? 'bullish' : median < 0 ? 'bearish' : 'neutral';
		result.push({
			id: 'market-median-daily',
			indicator: '銘柄ごとの前日比中央値',
			direction: status === 'bullish' ? 'up' : status === 'bearish' ? 'down' : undefined,
			fact:
				status === 'bullish'
					? '比較できた銘柄の前日比中央値はプラスでした。'
					: status === 'bearish'
						? '比較できた銘柄の前日比中央値はマイナスでした。'
						: '比較できた銘柄の前日比中央値はゼロでした。',
			interpretation:
				'銘柄ごとの前日比を並べたときの中央の値です。平均とあわせると分布の違いを確認できます。',
			evidenceKeys: ['median_daily_change', 'comparable_count'],
			educationKey: null
		});
	}

	const universe = value(evidence, 'universe_count');
	const missing = value(evidence, 'missing_count');
	if (comparable !== null && universe !== null && missing !== null && universe > 0) {
		result.push({
			id: 'market-comparison-coverage',
			indicator: '集計データの範囲',
			fact: '集計対象と、前日比を比較できた銘柄数を確認できます。',
			interpretation:
				'前日比を計算できない銘柄は値動きの内訳に含まれません。集計結果は比較できた銘柄の範囲で読み取ります。',
			evidenceKeys: ['universe_count', 'comparable_count', 'missing_count'],
			educationKey: null
		});
	}

	const sectorDifference = value(evidence, 'sector_minus_market');
	if (sectorDifference !== null && average !== null) {
		const status = sectorDifference > 0 ? 'bullish' : sectorDifference < 0 ? 'bearish' : 'neutral';
		result.push({
			id: 'sector-market-difference',
			indicator: '市場平均との差',
			direction: status === 'bullish' ? 'up' : status === 'bearish' ? 'down' : undefined,
			fact:
				status === 'bullish'
					? 'この業種の前日比平均は市場全体を上回りました。'
					: status === 'bearish'
						? 'この業種の前日比平均は市場全体を下回りました。'
						: 'この業種と市場全体の前日比平均は同じでした。',
			interpretation:
				'業種と市場全体の一日分の平均変化を比べています。業種の銘柄数や個別銘柄の違いは別に確認してください。',
			evidenceKeys: ['sector_minus_market', 'equal_weight_daily'],
			educationKey: null
		});
	}

	return result;
}
