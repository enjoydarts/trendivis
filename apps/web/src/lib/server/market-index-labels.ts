import type { MarketIndexProvider } from './market-index-store.ts';

const indexNames: Record<string, string> = {
	GSPC: 'S&P 500',
	SOX: 'PHLX Semiconductor',
	VIX: 'Cboe Volatility Index',
	DJI: 'Dow Jones Industrial Average',
	IXIC: 'NASDAQ Composite',
	NDX: 'NASDAQ 100',
	N225: '日経平均株価 (Nikkei 225)',
	GDAXI: 'DAX',
	HSI: 'Hang Seng',
	'0000': 'TOPIX',
	'0028': 'TOPIX Core30'
};

export function marketIndexLabel(provider: MarketIndexProvider, rawCode: string) {
	const code = provider === 'eodhd' ? rawCode.replace(/\.INDX$/, '') : rawCode;
	return {
		code,
		symbol: provider === 'eodhd' ? `${code}.INDX` : code,
		name: Object.hasOwn(indexNames, code) ? indexNames[code] : code
	};
}
