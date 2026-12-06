# Market data providers

Trendivis ships fixture adapters and optional, read-only HTTP adapters for J-Quants V2 and EODHD. The analysis workspace uses synthetic data. Private market data pages support manual daily price imports.

## Check from the app

Open **Data connections** after [enabling owner sign-in with passkeys](../../README.md#owner-sign-in-with-passkeys) and [setting up credential encryption](../../README.md#save-market-data-credentials). Register the provider API key in that page. Trendivis stores it encrypted and clears the input after saving. The key can be replaced or removed in the same page.

To verify a saved key, choose the provider, a symbol, and a trading date. The result shows the call count and dates returned. The diagnostic does not persist the returned historical bars.

To save daily prices, open **Market data** and submit one symbol and date range. Trendivis writes unique daily revisions to private R2 storage and records the source and observations in D1. Repeated prices use the existing revision. Open the chart from the import result to view the requested date range. The symbol list opens the latest stored history. Each chart reads up to 400 sessions and 20 R2 objects and shows when more history exists.

## Preview a request

Run from the repository root. The default mode validates the input and prints the request plan without reading an API key or making a request.

```sh
pnpm market:check --provider jquants --symbol 7203 --from 2026-08-19 --to 2026-08-19
pnpm market:check --provider eodhd --symbol AAPL --from 2026-11-23 --to 2026-11-27
```

Run the provider check from the app using a date within your account's data coverage. For J-Quants, use a JPX trading session as the starting date so the diagnostic can verify the listing as of that day. The app reports the number of requests, bar count, date coverage, and latest fetch observation.

The date range may contain up to 31 calendar days. The default maximum is five requests for J-Quants and two for EODHD, including the listing lookup and any pages. The CLI's `--max-calls` option lets you preview other limits from two to five without contacting a provider. Providers return errors without automatic retries.

## Data boundaries

- J-Quants keeps full listing codes and the Japanese and English names. When a four-character code is provided, it selects the ordinary line with a trailing zero. Raw daily OHLCV is kept separate from upstream adjustments.
- EODHD checks the venue and currency against the US listing. Its split-adjusted volume is preserved as supplied and is excluded from raw turnover calculations. Its adjusted close is kept separate from unadjusted OHLC.
- Both adapters timestamp bars when the response was observed. The fetch time records availability for this run. Historical data does not establish the original publication time.
- Keep real market data in the private environment and within the provider's terms. Automated ingestion, point-in-time calendars, and live publication are separate work.

[J-Quants listing reference](https://jpx-jquants.com/ja/spec/eq-master) · [J-Quants daily reference](https://jpx-jquants.com/ja/spec/eq-bars-daily) · [EODHD listing reference](https://eodhd.com/financial-apis/exchanges-api-list-of-tickers-and-trading-hours) · [EODHD daily reference](https://eodhd.com/financial-apis/api-for-historical-data-and-volumes)
