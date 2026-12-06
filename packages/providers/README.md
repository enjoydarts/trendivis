# Market data providers

Trendivis ships fixture adapters and optional, read-only HTTP adapters for J-Quants V2 and EODHD. The analysis workspace continues to use synthetic data. Use the one-instrument diagnostic to verify a configured provider and inspect metadata before wiring bulk ingestion.

## Check from the local app

Open **Data connections** in the running local app. To run the check, enable [owner sign-in with passkeys](../../README.md#owner-sign-in-with-passkeys), use the configured `http://localhost` origin with the port of the development server, and sign in.

Choose the provider, a symbol, and a trading date. Enter your provider key in the password field and start the check. The app uses it for that check and clears the input. The result shows the call count and dates returned. The diagnostic stores neither the API key nor the returned historical bars.

## Preview a request

Run from the repository root. The default mode validates the input and prints the request plan without reading an API key or making a request.

```sh
pnpm market:check --provider jquants --symbol 7203 --from 2026-08-19 --to 2026-08-19
pnpm market:check --provider eodhd --symbol AAPL --from 2026-11-23 --to 2026-11-27
```

To send a request, configure `JQUANTS_API_KEY` or `EODHD_API_TOKEN` in your local environment and add `--live`. Use a date within your account's data coverage. For J-Quants, use a JPX trading session as the starting date so the diagnostic can verify the listing as of that day. Keep keys outside Git and chat. The diagnostic reports the number of requests, bar count, date coverage, and latest fetch observation. It creates no files and writes no market data to D1 or R2.

The date range may contain up to 31 calendar days. The default maximum is five requests for J-Quants and two for EODHD, including the listing lookup and any pages. Use `--max-calls 2` through `--max-calls 5` to set a limit for a single invocation. Providers return errors without automatic retries. Exit code 2 means the provider returned no bars for the selected interval.

## Data boundaries

- J-Quants keeps full listing codes and the Japanese and English names. When a four-character code is provided, it selects the ordinary line with a trailing zero. Raw daily OHLCV is kept separate from upstream adjustments.
- EODHD checks the venue and currency against the US listing. Its split-adjusted volume is preserved as supplied and is excluded from raw turnover calculations. Its adjusted close is kept separate from unadjusted OHLC.
- Both adapters timestamp bars when the response was observed. The fetch time records availability for this run. Historical data does not establish the original publication time.
- Keep real market data in the private environment and within the provider's terms. Automated ingestion, point-in-time calendars, and live publication are separate work.

[J-Quants listing reference](https://jpx-jquants.com/ja/spec/eq-master) · [J-Quants daily reference](https://jpx-jquants.com/ja/spec/eq-bars-daily) · [EODHD listing reference](https://eodhd.com/financial-apis/exchanges-api-list-of-tickers-and-trading-hours) · [EODHD daily reference](https://eodhd.com/financial-apis/api-for-historical-data-and-volumes)
