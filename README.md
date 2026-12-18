# Trendivis

**Explore Japanese and US markets in one self-hosted research workspace.** Trendivis brings market breadth, company discovery, technical charts, watchlists, and saved research together in a responsive interface. Its local demo lets you explore the workflow with synthetic data before connecting your own data sources.

[Try the local demo](#quick-start) · [Self-hosting guide](docs/self-hosting.md) · [Contribute](CONTRIBUTING.md)

![Trendivis market overview with Japanese and US market performance, daily breadth, and sector trends](docs/images/market-today.png)

_Market overview running locally with synthetic demo data._

## What you can do

- Browse Japanese and US market summaries and discover companies by market, symbol, or research filters.
- View saved daily price charts and search archived index data, including SOX and TOPIX.
- Import price history from J-Quants, EODHD, or your own CSV file.
- Keep a passkey-protected owner workspace with watchlists, saved research, and collection status.
- Run technical analysis locally with the optional Python analysis worker.

### Discover companies

Filter by budget, dividends, growth, financial stability, valuation, and price trends where the inputs are available.

![Discover showing Japanese equity filters and two matching companies in one results card](docs/images/discover-japan.png)

_Japanese equity discovery with budget and dividend filters._

### Explore price history

Review historical prices by day, week, or month, with indicator overlays and explanations of how to read them.

![Company research screen showing price history and a 20-day moving average](docs/images/company-research.png)

_Company research with a daily price chart and moving average. All screenshots depict synthetic data in the Japanese-language UI._

## Quick start

Use Node.js 24 or newer and pnpm 10.34.9. No provider API key is required for the demo.

Create `apps/web/.dev.vars` and add the following setting, preserving other settings if the file already exists.

```dotenv
INSIGHTS_MODE=demo
```

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open the [market overview](http://127.0.0.1:5173/today) or [company discovery](http://127.0.0.1:5173/discover?market=JP). Select a company from the results to explore its price chart. The app uses local D1 and R2 storage.

## Use live market data

To use your own J-Quants or EODHD data, configure owner sign-in, create a vault encryption key, and add provider credentials in **Data connections**. Hosted scheduled collection runs in a separate Worker and requires Cloudflare resources. Review your provider's terms before importing or sharing data. Start with the [self-hosting guide](docs/self-hosting.md) and [provider notes](packages/providers/README.md).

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
- [Authenticated analysis API](docs/private-analysis-api.md)

## Project structure

- `apps/web` — SvelteKit application for Cloudflare Workers
- `packages/providers` — market-data adapters, exchange calendars, and CSV parsing
- `packages/core` — shared analysis and scoring logic
- `packages/contracts` — shared data types
- `migrations` — D1 schema history
- `workers/analysis` — optional local Python analysis engine

## License

Trendivis is released under the [MIT License](LICENSE). Third-party dependencies retain their own licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md).
