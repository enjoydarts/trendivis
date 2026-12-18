# Market data providers

This package contains Trendivis's synthetic fixture adapters, read-only HTTP adapters for J-Quants V2 and EODHD, exchange calendars, and CSV parsing. Connect your own provider account to import market data into a passkey-protected installation. The local demo runs with synthetic data. See the [market data guide](../../docs/market-data.md) for supported instruments and collection modes.

## Check from the app

Open **Data connections** after enabling owner sign-in with passkeys and setting up credential encryption. Register the provider API key on that page. Trendivis stores it encrypted and clears the input after saving. The key can be replaced or removed on the same page. [Passkey setup](../../docs/self-hosting.md#local-installation-with-passkeys) · [Credential setup](../../docs/self-hosting.md#save-market-data-credentials)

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

Manual imports, connection checks and scheduled acquisition reserve a request allowance before fetching and charge the actual outbound calls. Save the shared installation limits under **Market data → Request budgets**. A zero limit pauses requests for that period. Before limits are saved, manual actions use 100 calls per UTC day and 3,000 per UTC month for J-Quants, and 20 per day and 600 per month for EODHD. An installation can set different manual defaults with `MARKET_JQUANTS_DAILY_CALL_LIMIT`, `MARKET_JQUANTS_MONTHLY_CALL_LIMIT`, `MARKET_EODHD_DAILY_CALL_LIMIT`, and `MARKET_EODHD_MONTHLY_CALL_LIMIT` in the web Worker environment. The vendor account may be shared with other applications.

## Data boundaries

- J-Quants keeps full listing codes and the Japanese and English names. When a four-character code is provided, it selects the ordinary line with a trailing zero. Raw daily OHLCV is kept separate from upstream adjustments.
- Enter `TOPIX` with J-Quants for the daily index level. The dedicated TOPIX endpoint is available on Light and higher plans. The index uses points and has no reported volume. [TOPIX daily bars](https://jpx-jquants.com/ja/spec/idx-bars-daily-topix) · [J-Quants data coverage by plan](https://jpx-jquants.com/ja/spec/data-spec)
- EODHD checks the venue and currency against the US listing. Its split-adjusted volume is preserved as supplied and is excluded from raw turnover calculations. Its adjusted close is kept separate from unadjusted OHLC.
- EODHD index histories include the PHLX Semiconductor and S&P 500 (`SOX.INDX` and `GSPC.INDX`) and other saved index series available through the index feed. The index and US listing namespaces stay distinct. Index observations carry `null` volume.
- Both adapters timestamp bars when the response was observed. The fetch time records availability for this run. Historical data does not establish the original publication time.
- Offline analysis inputs select revisions available by the run cutoff, after the exchange close and a provider-specific delivery buffer. The supplied JPX and US cash-equity calendars cover 2025–2027. Eligible J-Quants equity histories require an explicit adjustment type and factor for every session. Older data imported without those fields can be re-imported to capture them. TOPIX and supported EODHD indices can supply benchmark inputs. EODHD stock split-adjusted OHLC input requires separately verified split history.
- The **Split history** control can save a dated observation for an imported EODHD stock or ETF. It counts as one request against the same budget as downloads. These observations preserve reported split factors. Eligibility for raw-volume and turnover calculations requires an independently verified source.
- Keep real market data in the private environment and within the provider's terms. See the [self-hosting guide](../../docs/self-hosting.md) for the separate Worker and optional US watchlist or Japan whole-market acquisition.

[J-Quants listing reference](https://jpx-jquants.com/ja/spec/eq-master) · [J-Quants daily reference](https://jpx-jquants.com/ja/spec/eq-bars-daily) · [EODHD listing reference](https://eodhd.com/financial-apis/exchanges-api-list-of-tickers-and-trading-hours) · [EODHD daily reference](https://eodhd.com/financial-apis/api-for-historical-data-and-volumes)
