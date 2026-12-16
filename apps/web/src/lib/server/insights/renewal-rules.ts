import type { InsightsCompany, InsightsMarket } from '@trendivis/contracts';
import type { RenewalChange, RenewalMarket } from '../../insights/renewal.ts';
import { calculateCloseOnlyIndicators } from './price-analysis.ts';

type Evidence = Pick<
	RenewalChange,
	| 'rule'
	| 'title'
	| 'question'
	| 'previous'
	| 'current'
	| 'threshold'
	| 'previousThreshold'
	| 'unit'
>;

function positive(value: number | null | undefined): value is number {
	return value != null && Number.isFinite(value) && value > 0;
}

function average(values: (number | null | undefined)[]) {
	return values.every(positive) && values.length
		? values.reduce((sum, value) => sum + value, 0) / values.length
		: null;
}

export function renewalMetrics(
	company: InsightsCompany,
	sessions: readonly string[],
	priorVolumeRatio?: number | null,
	benchmark?: ReadonlyMap<string, number>
) {
	const closes = new Map(company.chart.map(({ date, close }) => [date, close]));
	const recent = sessions.slice(-22).map((date) => closes.get(date));
	const previous = recent.at(-2);
	const beforePrevious = recent.at(-3);
	const current = recent.at(-1);
	const returnPct = positive(previous) && positive(current) ? (current / previous - 1) * 100 : null;
	const previousAverage = recent.length >= 21 ? average(recent.slice(-21, -1)) : null;
	const currentAverage = recent.length >= 21 ? average(recent.slice(-20)) : null;
	const events: Evidence[] = [];
	const priceJudged =
		positive(previous) && positive(current) && previousAverage !== null && currentAverage !== null;
	if (priceJudged) {
		const up = previous <= previousAverage && current > currentAverage;
		const down = previous >= previousAverage && current < currentAverage;
		if (up || down) {
			events.push({
				rule: up ? 'SMA20_UP' : 'SMA20_DOWN',
				title: up ? '終値が20日平均を上回りました' : '終値が20日平均を下回りました',
				question: up ? '期限の終値は20日平均より上か？' : '期限の終値は20日平均より下か？',
				previous,
				current,
				threshold: currentAverage,
				previousThreshold: previousAverage,
				unit: 'price'
			});
		}
	}
	const ratio = company.volumeRatio20;
	const volumeJudged =
		ratio != null &&
		Number.isFinite(ratio) &&
		ratio >= 0 &&
		priorVolumeRatio != null &&
		Number.isFinite(priorVolumeRatio) &&
		priorVolumeRatio >= 0;
	if (volumeJudged && priorVolumeRatio < 2 && ratio >= 2) {
		events.push({
			rule: 'RVOL20_SPIKE',
			title: '出来高が直前20日平均の2倍以上になりました',
			question: '期限の出来高は直前20日平均以上か？',
			previous: priorVolumeRatio,
			current: ratio,
			threshold: 2,
			previousThreshold: 2,
			unit: '×'
		});
	}

	// The same contiguous series initializes both sides of the Wilder comparison.
	const series: { session: string; close: number; volume: null }[] = [];
	for (const session of sessions) {
		const close = closes.get(session);
		if (positive(close)) series.push({ session, close, volume: null });
		else series.length = 0;
	}
	if (series.length >= 30) {
		const values = calculateCloseOnlyIndicators(series);
		const p = values.at(-2)?.rsi14;
		const t = values.at(-1)?.rsi14;
		if (p != null && t != null) {
			const rule =
				p >= 30 && t < 30
					? 'RSI14_LOW'
					: p < 30 && t >= 30
						? 'RSI14_RECOVER'
						: p <= 70 && t > 70
							? 'RSI14_HIGH'
							: p > 70 && t <= 70
								? 'RSI14_COOL'
								: null;
			if (rule) {
				const line = rule === 'RSI14_LOW' || rule === 'RSI14_RECOVER' ? 30 : 70;
				const above = rule === 'RSI14_LOW' || rule === 'RSI14_RECOVER';
				events.push({
					rule,
					previous: p,
					current: t,
					threshold: line,
					previousThreshold: line,
					unit: 'RSI',
					title:
						rule === 'RSI14_LOW'
							? 'RSIが30を下回りました'
							: rule === 'RSI14_RECOVER'
								? 'RSIが30以上に戻りました'
								: rule === 'RSI14_HIGH'
									? 'RSIが70を上回りました'
									: 'RSIが70以下に戻りました',
					question: above ? '期限のRSIは30以上か？' : '期限のRSIは70以下か？'
				});
			}
		}
	}
	if (benchmark && sessions.length >= 22) {
		const relative = (offset: number) => {
			const first = sessions.at(offset - 20)!;
			const last = sessions.at(offset)!;
			const s = closes.get(first),
				e = closes.get(last);
			const bs = benchmark.get(first),
				be = benchmark.get(last);
			return positive(s) && positive(e) && positive(bs) && positive(be)
				? (e / s - be / bs) * 100
				: null;
		};
		const p = relative(-2),
			t = relative(-1);
		if (p !== null && t !== null) {
			const up = p <= 0 && t > 0,
				down = p >= 0 && t < 0;
			if (up || down)
				events.push({
					rule: up ? 'REL20_UP' : 'REL20_DOWN',
					previous: p,
					current: t,
					threshold: 0,
					previousThreshold: 0,
					unit: 'pp',
					title: up ? '20日騰落率が市場指数を上回りました' : '20日騰落率が市場指数を下回りました',
					question: up ? '期限も20日騰落率は指数より上か？' : '期限も20日騰落率は指数より下か？'
				});
		}
	}
	return {
		returnPct,
		previousChangePct:
			positive(previous) && positive(beforePrevious) ? (previous / beforePrevious - 1) * 100 : null,
		previousClose: previous ?? null,
		currentClose: current ?? null,
		judged: priceJudged && volumeJudged,
		events
	};
}

export function renewalHeadline(
	item: Pick<
		RenewalMarket,
		'market' | 'scope' | 'total' | 'compared' | 'up' | 'flat' | 'down' | 'indexReturn'
	>
) {
	const market: Record<InsightsMarket, string> = { JP: '日本', US: '米国' };
	const index = item.market === 'JP' ? 'TOPIX' : 'S&P 500';
	const scope = item.scope === 'full' ? market[item.market] + 'の普通株' : '取り込み済みの普通株';
	if (!item.total || item.compared / item.total < 0.8)
		return scope + 'の前取引日比は一部のみ確認できました';
	if ((item.indexReturn ?? 0) < 0 && item.up > item.compared / 2)
		return index + 'は下落し、' + scope + 'は上昇が過半数でした';
	if ((item.indexReturn ?? 0) > 0 && item.down > item.compared / 2)
		return index + 'は上昇し、' + scope + 'は下落が過半数でした';
	if (item.flat >= item.compared / 2) return scope + 'は横ばいが半数以上でした';
	if (item.up === item.down) return scope + 'は上昇と下落が同数でした';
	return scope + 'は' + (item.up > item.down ? '上昇' : '下落') + '銘柄が多くなりました';
}
