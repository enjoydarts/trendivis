import type { Instrument } from '@trendivis/contracts';

const fixtureJapaneseNames: Readonly<Record<string, string>> = {
	'706A': '光金計器',
	'951Q': '港電網',
	'325Q': '星野運輸',
	'881Q': 'さざなみホールディングス',
	'414Q': '暁繊維'
};

export function fixtureJapaneseName(provider: string, symbol: string): string | undefined {
	return provider === 'jquants-fixture' && Object.hasOwn(fixtureJapaneseNames, symbol)
		? fixtureJapaneseNames[symbol]
		: undefined;
}

export function instrumentName(
	instrument: Pick<Instrument, 'market' | 'name' | 'provider' | 'symbol' | 'localizedNames'>,
	locale: 'ja' | 'en'
): string {
	const nameLocale = instrument.market === 'US' ? 'en' : locale;
	return (
		instrument.localizedNames?.[nameLocale] ||
		(nameLocale === 'ja'
			? fixtureJapaneseName(instrument.provider, instrument.symbol)
			: undefined) ||
		instrument.name ||
		instrument.symbol
	);
}
