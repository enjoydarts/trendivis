# Trendivis

Trendivis is a self-hostable market research workspace for Japanese and US equities. Browse market data, explore companies, save price history, and review research from one responsive interface.

![Trendivis market overview with Japanese and US market performance, daily breadth, and sector trends](docs/images/market-today.png)

_Market overview running locally with synthetic demo data._

## What you can do

- Browse Japanese and US market summaries and discover companies by market, symbol, or research filters.
- View saved daily price charts and search archived index data, including SOX and TOPIX.
- Import price history from J-Quants, EODHD, or your own CSV file.
- Keep a passkey-protected owner workspace with watchlists, saved research, and collection status.
- Run technical analysis locally with the optional Python analysis worker.

The local setup uses synthetic fixture data and needs no provider credentials. Live provider access uses your own accounts and API keys. Hosted scheduled collection requires Cloudflare resources and is disabled by default. Review each provider's terms before importing or sharing its data.

![Discover showing Japanese equity filters and two matching companies in one results card](docs/images/discover-japan.png)

_Discover groups matching companies into one results card. Shown with synthetic demo data._

## Quick start

Use Node.js 24 or newer and pnpm 10.34.9.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The default configuration serves demo data using local D1 and R2 storage.

## Use live market data

To use your own J-Quants or EODHD data, configure owner sign-in, create a vault encryption key, and add provider credentials in **Data connections**. Scheduled collection runs in a separate Worker. Start with the [self-hosting guide](docs/self-hosting.md) and [provider notes](packages/providers/README.md).

You can also import your own CSV without configuring a market-data provider. The [CSV guide](docs/self-hosting.md#import-prices-from-csv) lists the supported columns and validation limits.

## Development

Run these checks from the repository root.

```sh
pnpm check
pnpm lint
pnpm test
pnpm build
```

Playwright runs the browser checks against local services on loopback. The passkey suite uses a virtual authenticator.

```sh
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:e2e:auth
pnpm test:e2e:insights
```

## Guides

- [Self-hosting and data setup](docs/self-hosting.md)
- [Market data and coverage](docs/market-data.md)
- [Technical indicators](docs/technical-indicators.md)
- [Optional AI analysis](docs/ai-analysis.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Offline analysis worker](workers/analysis/README.md)

## Project structure

- `apps/web` — SvelteKit application for Cloudflare Workers
- `packages/providers` — market-data adapters, exchange calendars, and CSV parsing
- `packages/core` — shared analysis and scoring logic
- `packages/contracts` — shared data types
- `migrations` — D1 schema history
- `workers/analysis` — optional local Python analysis engine

## License

Trendivis is released under the [MIT License](LICENSE). Third-party dependencies retain their own licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md).
