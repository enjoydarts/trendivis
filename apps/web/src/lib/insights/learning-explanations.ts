type Observation = { session: string; value: number };

export const educationKeys: ReadonlySet<string> = new Set([
	'sma',
	'rsi14',
	'macd',
	'volume',
	'candles',
	'volatility',
	'adx14',
	'atr14',
	'bollinger',
	'relative-strength',
	'52week'
]);

export function companyLearningQuery(
	id?: string,
	market?: string | null,
	context?: URLSearchParams
): '' | `?${string}` {
	if (!id) return '';
	const params = new URLSearchParams({ from: id });
	if (market === 'JP' || market === 'US') params.set('market', market);
	for (const key of ['event', 'observation', 'snapshotId', 'returnTo', 'period']) {
		const value = context?.get(key);
		if (value) params.set(key, value);
	}
	return `?${params}`;
}

export function renewalLesson(rule: string) {
	if (rule.startsWith('RSI')) return 'rsi14';
	if (rule.startsWith('RVOL')) return 'volume';
	if (rule.startsWith('REL')) return 'relative-strength';
	return 'sma';
}

export function explainIndicator(indicator: string, observation?: Observation) {
	const caveat = '一つの指標だけで今後の値動きや売買の判断は決められません。';
	if (indicator === 'rsi14') {
		const value = observation?.value;
		return {
			state:
				value == null
					? null
					: value >= 70
						? '直近は上げの強さが大きめです。'
						: value <= 30
							? '直近は下げの強さが大きめです。'
							: '直近の上げ下げの強さは中間の範囲です。',
			meaning: 'RSIは直近14取引日の上げ下げの強さを0〜100で表します。',
			caveat,
			lesson: 'rsi14'
		};
	}
	if (indicator.startsWith('sma')) {
		return {
			state: null,
			meaning:
				'指定した期間の終値の平均です。終値と並べると、最近の値動きを過去の平均と比べられます。',
			caveat,
			lesson: 'sma'
		};
	}
	if (indicator === 'macdSignal') {
		return {
			state: null,
			meaning: 'MACDの9日平均です。MACD線と並べ、2本の位置関係や交差を比べます。',
			caveat,
			lesson: 'macd'
		};
	}
	if (indicator === 'macdHistogram') {
		return {
			state: observation
				? observation.value > 0
					? 'MACD線がシグナル線より上です。'
					: observation.value < 0
						? 'MACD線がシグナル線より下です。'
						: 'MACD線とシグナル線が同じ水準です。'
				: null,
			meaning: 'MACD線とシグナル線の差です。ゼロより上か下か、差が広がるか縮むかを見ます。',
			caveat,
			lesson: 'macd'
		};
	}
	if (indicator === 'macd') {
		return {
			state: null,
			meaning: '短期と長期の指数移動平均の差です。シグナル線やゼロの線とあわせて動きを見ます。',
			caveat,
			lesson: 'macd'
		};
	}
	return {
		state: observation ? (observation.value === 0 ? 'この時点では値がゼロです。' : null) : null,
		meaning: '短期と長期の移動平均の差をもとに、値動きの勢いを見ます。',
		caveat,
		lesson: 'macd'
	};
}

export function explainMarketBreadth({
	comparable,
	rising,
	falling,
	flat
}: {
	comparable: number;
	rising: number;
	falling: number;
	flat: number;
}) {
	if (comparable <= 0) return null;
	const state =
		rising > comparable / 2
			? '比較できた銘柄の過半数が上昇しました。'
			: falling > comparable / 2
				? '比較できた銘柄の過半数が下落しました。'
				: flat > comparable / 2
					? '比較できた銘柄の過半数が横ばいでした。'
					: '上昇・下落・横ばいのいずれも過半数には達しませんでした。';
	return {
		state,
		meaning: '一部の大型株だけの動きか、多くの銘柄に広がった動きかを見る手がかりになります。',
		caveat: '取引できた銘柄の数を数える集計です。値動きの原因は、この数字からは分かりません。'
	};
}
