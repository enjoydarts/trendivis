import type { Instrument } from '@trendivis/contracts';

const fixtureJapaneseNames: Record<string, Readonly<Record<string, string>>> = {
	'eodhd-fixture': {
		AXM: 'アクシオム素材',
		NSTR: '北極星ロボット工業',
		VLTA: 'ヴォルタラエネルギー',
		SIMX: 'サミット市場指数',
		ORBT: 'オービット・システムズ'
	},
	'jquants-fixture': {
		'706A': '光金計器',
		'951Q': '港電網',
		'325Q': '星野運輸',
		'881Q': 'さざなみホールディングス',
		'414Q': '暁繊維'
	}
};

export function fixtureJapaneseName(provider: string, symbol: string): string | undefined {
	const names = Object.hasOwn(fixtureJapaneseNames, provider)
		? fixtureJapaneseNames[provider]
		: undefined;
	return names && Object.hasOwn(names, symbol) ? names[symbol] : undefined;
}

export function instrumentName(
	instrument: Pick<Instrument, 'name' | 'provider' | 'symbol' | 'localizedNames'>,
	locale: 'ja' | 'en'
): string {
	return (
		instrument.localizedNames?.[locale] ||
		(locale === 'ja' ? fixtureJapaneseName(instrument.provider, instrument.symbol) : undefined) ||
		instrument.name ||
		instrument.symbol
	);
}
