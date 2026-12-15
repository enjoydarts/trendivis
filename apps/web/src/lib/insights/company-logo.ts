import type { InsightsMarket } from '@trendivis/contracts';

export function logoDevTicker(market: InsightsMarket, ticker: string): string {
	const normalized = ticker.trim().toUpperCase();
	if (market !== 'JP') return normalized;
	const issue = /^[A-Z0-9]{4}0$/.test(normalized) ? normalized.slice(0, 4) : normalized;
	return `${issue}.T`;
}

export function logoDevDomain(value: string | null | undefined): string | null {
	if (!value?.trim()) return null;
	try {
		const url = new URL(value.includes('://') ? value : `https://${value}`);
		if (
			!['https:', 'http:'].includes(url.protocol) ||
			!url.hostname ||
			url.username ||
			url.password
		)
			return null;
		return url.hostname.toLowerCase().replace(/^www\./, '');
	} catch {
		return null;
	}
}

export function logoDevImageUrl(input: {
	market: InsightsMarket;
	ticker: string;
	domain?: string | null;
	token?: string;
	size?: number;
}): string | null {
	const token = input.token?.trim();
	if (!token?.startsWith('pk_')) return null;
	const domain = logoDevDomain(input.domain);
	const lookup = domain ?? logoDevTicker(input.market, input.ticker);
	if (!lookup) return null;
	const url = new URL(
		`/${domain ? '' : 'ticker/'}${encodeURIComponent(lookup)}`,
		'https://img.logo.dev'
	);
	url.searchParams.set('size', String(Math.min(800, Math.max(16, input.size ?? 48))));
	url.searchParams.set('format', 'png');
	url.searchParams.set('fallback', '404');
	url.searchParams.set('token', token);
	return url.toString();
}
