export type OhlcPoint = {
	session: string;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number | null;
	volume: number | null;
};

export type OhlcPeriod = 'day' | 'week' | 'month';
type CompletePoint = OhlcPoint & { open: number; high: number; low: number; close: number };

export function ohlcBucketStart(session: string, period: OhlcPeriod) {
	if (period === 'day') return session;
	if (period === 'month') return session.slice(0, 7) + '-01';
	const date = new Date(session + 'T00:00:00Z');
	date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
	return date.toISOString().slice(0, 10);
}

function hasOhlc(point: OhlcPoint | undefined): point is CompletePoint {
	return (
		!!point &&
		point.open !== null &&
		point.high !== null &&
		point.low !== null &&
		point.close !== null
	);
}

export function aggregateStoredOhlc(
	points: readonly OhlcPoint[],
	period: OhlcPeriod,
	timeline?: readonly string[]
) {
	const bySession = new Map(points.map((point) => [point.session, point]));
	const groups = new Map<string, string[]>();
	const sessions = period === 'day' ? points.map((point) => point.session) : (timeline ?? []);
	for (const session of sessions) {
		const time = ohlcBucketStart(session, period);
		const group = groups.get(time) ?? [];
		group.push(session);
		groups.set(time, group);
	}
	const candles: { time: string; open: number; high: number; low: number; close: number }[] = [];
	const volumes: { time: string; volume: number; positive: boolean | null }[] = [];
	for (const [time, expected] of groups) {
		const observed = expected.map((session) => bySession.get(session));
		const ohlc = observed.filter(hasOhlc);
		const first = ohlc[0];
		const last = ohlc.at(-1);
		const complete = ohlc.length === expected.length && first && last;
		if (complete) {
			candles.push({
				time,
				open: first.open,
				high: Math.max(...ohlc.map((point) => point.high)),
				low: Math.min(...ohlc.map((point) => point.low)),
				close: last.close
			});
		}
		const volume = observed.map((point) => point?.volume);
		if (volume.every((value): value is number => value != null)) {
			volumes.push({
				time,
				volume: volume.reduce((total, value) => total + value, 0),
				positive: complete ? last.close >= first.open : null
			});
		}
	}
	return { candles, volumes };
}
