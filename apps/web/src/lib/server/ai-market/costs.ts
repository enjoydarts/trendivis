export type Usage = {
	inputTotal: number | null;
	inputUncached: number | null;
	cacheRead: number | null;
	cacheWrite5m: number | null;
	cacheWrite1h: number | null;
	outputTotal: number | null;
	reasoningTokens: number | null;
	accountCostUsd: string | null;
};
export type PriceRates = {
	input: string;
	output: string;
	cacheRead?: string;
	cacheWrite5m?: string;
	cacheWrite1h?: string;
	routeCacheWrite?: string;
	routeReasoning?: string;
};
const pico = 1_000_000_000_000n;
const million = 1_000_000n;

export function usdToPico(amount: string): number | null {
	if (!/^\d{1,8}(\.\d{1,12})?$/.test(amount)) return null;
	const [whole, decimals = ''] = amount.split('.');
	const value = BigInt(whole!) * pico + BigInt(decimals.padEnd(12, '0'));
	return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** Parses only user-entered budget values, including valid HTML number forms. */
export function budgetUsdToPico(amount: string): number | null {
	if (amount.length > 128) return null;
	// HTML number inputs can serialize values as `.5` or `1e-6`; keep this
	// compatibility isolated from provider pricing normalization above.
	const match = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(amount);
	if (!match) return null;
	const whole = match[1] ?? '0';
	const decimals = match[3] ?? match[2] ?? '';
	const digits = `${whole}${decimals}`.replace(/^0+(?=\d)/, '');
	const exponent = Number(match[4] ?? '0');
	if (!Number.isSafeInteger(exponent) || exponent < -24 || exponent > 24) return null;
	const shift = 12 - decimals.length + exponent;
	const coefficient = BigInt(digits);
	let value = coefficient;
	if (shift >= 0) value *= 10n ** BigInt(shift);
	else {
		const divisor = 10n ** BigInt(-shift);
		if (coefficient % divisor !== 0n) return null;
		value /= divisor;
	}
	return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

export function picoToUsd(amount: number | null) {
	if (amount === null) return null;
	const value = BigInt(amount);
	return `${value / pico}.${String(value % pico).padStart(12, '0')}`;
}

function estimate(rates: [string | undefined, number | null][]) {
	let sum = 0n;
	for (const [rate, tokens] of rates) {
		if (!tokens) continue;
		const parsed = rate === undefined ? null : usdToPico(rate);
		if (parsed === null || !Number.isSafeInteger(tokens) || tokens < 0) return null;
		sum += BigInt(parsed) * BigInt(tokens);
	}
	const rounded = (sum + million - 1n) / million;
	return rounded <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rounded) : null;
}

export function usageCost(provider: string, usage: Usage, rates: PriceRates) {
	if (provider === 'openrouter') {
		const amount = usage.accountCostUsd === null ? null : usdToPico(usage.accountCostUsd);
		return amount === null
			? ({ amount, basis: 'unknown' } as const)
			: ({ amount, basis: 'provider_reported' } as const);
	}
	if (usage.inputUncached === null || usage.outputTotal === null)
		return { amount: null, basis: 'unknown' } as const;
	const accounted =
		usage.inputUncached +
		(usage.cacheRead ?? 0) +
		(usage.cacheWrite5m ?? 0) +
		(usage.cacheWrite1h ?? 0);
	if (usage.inputTotal !== null && usage.inputTotal !== accounted)
		return { amount: null, basis: 'unknown' } as const;
	const amount = estimate([
		[rates.input, usage.inputUncached],
		[rates.cacheRead, usage.cacheRead],
		[rates.cacheWrite5m, usage.cacheWrite5m],
		[rates.cacheWrite1h, usage.cacheWrite1h],
		[rates.output, usage.outputTotal]
	]);
	return amount === null
		? ({ amount, basis: 'unknown' } as const)
		: ({ amount, basis: 'calculated_from_usage' } as const);
}

export function proposedBudget(rates: PriceRates, input: number, output: number) {
	const worstInput = [
		rates.input,
		rates.cacheRead,
		rates.cacheWrite5m,
		rates.cacheWrite1h,
		rates.routeCacheWrite
	]
		.filter((rate): rate is string => rate !== undefined)
		.reduce(
			(highest, rate) => ((usdToPico(rate) ?? -1) > (usdToPico(highest) ?? -1) ? rate : highest),
			rates.input
		);
	const worstOutput =
		rates.routeReasoning &&
		(usdToPico(rates.routeReasoning) ?? -1) > (usdToPico(rates.output) ?? -1)
			? rates.routeReasoning
			: rates.output;
	return estimate([
		[worstInput, input],
		[worstOutput, output]
	]);
}

export function jstDate(at: string) {
	return new Date(Date.parse(at) + 9 * 3_600_000).toISOString().slice(0, 10);
}
