import type { Bar, Instrument, NormalizedBar } from '@trendivis/contracts';

const ohlcvFields = ['open', 'high', 'low', 'close', 'volume'] as const;
const priceBases = new Set(['raw', 'split_adjusted', 'total_return_adjusted']);
const utcTimestamp =
	/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/;

type Ohlcv = Pick<NormalizedBar, (typeof ohlcvFields)[number]>;

function isSession(value: unknown): boolean {
	if (
		typeof value !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
		value.startsWith('0000-')
	) {
		return false;
	}
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isUtcTimestamp(value: unknown): boolean {
	return typeof value === 'string' && utcTimestamp.test(value) && isSession(value.slice(0, 10));
}

function hasText(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function validateOhlcv({ open, high, low, close, volume }: Ohlcv): void {
	const prices = [open, high, low, close];
	if (prices.some((price) => price !== null && (!Number.isFinite(price) || price <= 0))) {
		throw new Error('OHLC prices must be positive finite numbers or null');
	}
	if (volume !== null && (!Number.isFinite(volume) || volume < 0)) {
		throw new Error('Bar volume must be a nonnegative finite number or null');
	}
	const trades = [open, close].filter((price) => price !== null);
	if (
		(high !== null && ((low !== null && high < low) || trades.some((price) => high < price))) ||
		(low !== null && trades.some((price) => low > price))
	) {
		throw new Error('Invalid OHLC price range');
	}
}

/** Validate one price series after its revisions have been selected for an as-of time. */
export function validateNormalizedBars(bars: readonly NormalizedBar[]): void {
	const first = bars[0];
	let previousSession: string | undefined;
	for (const bar of bars) {
		if (
			![bar.instrument_id, bar.provider, bar.currency, bar.revision].every(hasText) ||
			(bar.market !== 'US' && bar.market !== 'JP')
		) {
			throw new Error('Invalid bar identity or revision');
		}
		if (
			bar.instrument_id !== first.instrument_id ||
			bar.provider !== first.provider ||
			bar.currency !== first.currency ||
			bar.market !== first.market
		) {
			throw new Error('Mismatched instrument, market, provider or currency identity');
		}
		if (
			!priceBases.has(bar.adjustment_policy) ||
			bar.adjustment_policy !== first.adjustment_policy
		) {
			throw new Error('Invalid or mixed bar price basis');
		}
		if (
			!isSession(bar.session) ||
			(previousSession !== undefined && bar.session <= previousSession)
		) {
			throw new Error('Invalid, duplicate or unordered bar session');
		}
		if (!isUtcTimestamp(bar.available_at)) {
			throw new Error('Invalid UTC bar availability timestamp');
		}
		if (bar.ingested_at !== undefined && !isUtcTimestamp(bar.ingested_at)) {
			throw new Error('Invalid UTC bar ingestion timestamp');
		}
		if (!Array.isArray(bar.quality_flags) || !bar.quality_flags.every(hasText)) {
			throw new Error('Invalid bar quality flags');
		}
		validateOhlcv(bar);
		validateOhlcv({
			open: bar.open_raw ?? null,
			high: bar.high_raw ?? null,
			low: bar.low_raw ?? null,
			close: bar.close_raw ?? null,
			volume: bar.volume_raw ?? null
		});
		for (const field of ohlcvFields) {
			if (bar[field] === null && !bar.quality_flags.includes(`missing_${field}`)) {
				throw new Error(`Null ${field} requires missing_${field} quality flag`);
			}
			const raw = bar[`${field}_raw`];
			if (
				bar.adjustment_policy === 'raw' &&
				raw !== undefined &&
				raw !== null &&
				bar[field] !== null &&
				raw !== bar[field]
			) {
				throw new Error(`Raw ${field} disagrees with the primary raw series`);
			}
		}
		previousSession = bar.session;
	}
}

export function normalizeV03Bars(instrument: Instrument, bars: readonly Bar[]): NormalizedBar[] {
	if (!hasText(instrument.symbol)) throw new Error('Invalid instrument symbol');
	const normalized = bars.map((bar): NormalizedBar => {
		const quality_flags: string[] = [];
		const volume = Number.isFinite(bar.volume) ? bar.volume : null;
		const splitAdjustedVolume = bar.volumeBasis === 'split_adjusted';
		if (splitAdjustedVolume) quality_flags.push('split_adjusted_volume');
		if (volume === null) quality_flags.push('missing_volume');
		if (bar.volume !== null && volume === null) quality_flags.push('non_finite_volume');
		// Legacy adjusted series carry no corporate action provenance.
		if (bar.basis !== 'raw') {
			quality_flags.push('unverified_price_adjustment');
		} else if (bar.adjustedClose !== null) {
			quality_flags.push(
				Number.isFinite(bar.adjustedClose)
					? 'unverified_adjusted_close'
					: 'non_finite_adjusted_close'
			);
		}
		const raw =
			bar.basis === 'raw'
				? {
						open_raw: bar.open,
						high_raw: bar.high,
						low_raw: bar.low,
						close_raw: bar.close
					}
				: {};
		return {
			instrument_id: instrument.id,
			market: instrument.market,
			session: bar.session,
			provider: instrument.provider,
			revision: bar.revision,
			available_at: bar.availableAt,
			currency: instrument.currency,
			adjustment_policy: bar.basis,
			open: bar.open,
			high: bar.high,
			low: bar.low,
			close: bar.close,
			volume,
			...raw,
			...(bar.basis === 'raw' || splitAdjustedVolume
				? { volume_raw: splitAdjustedVolume ? null : volume }
				: {}),
			quality_flags
		};
	});
	validateNormalizedBars(normalized);
	return normalized;
}
