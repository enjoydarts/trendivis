const labels: Record<string, string> = {
	universe_count: '集計対象',
	comparable_count: '比較できた銘柄',
	missing_count: '比較できなかった銘柄',
	advancers: '上昇',
	decliners: '下落',
	unchanged: '横ばい',
	advance_share: '上昇した割合',
	equal_weight_daily: '前日比の平均',
	median_daily_change: '前日比の中央値',
	sector_minus_market: '市場平均との差'
};

const integer = new Intl.NumberFormat('ja-JP');
const change = new Intl.NumberFormat('ja-JP', {
	maximumFractionDigits: 2,
	signDisplay: 'exceptZero'
});
const percent = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });

export function formatMarketAnalysisEvidence(key: string, datum: Record<string, unknown>) {
	const label = Object.hasOwn(labels, key) ? labels[key] : undefined;
	if (!label || typeof datum.value !== 'number' || !Number.isFinite(datum.value)) return null;
	if (datum.unit === 'count') return { label, amount: `${integer.format(datum.value)}銘柄` };
	if (key === 'advance_share') return { label, amount: `${percent.format(datum.value)}%` };
	const unit = datum.unit === 'percentage_points' ? 'ポイント' : '%';
	return { label, amount: `${change.format(datum.value)}${unit}` };
}
