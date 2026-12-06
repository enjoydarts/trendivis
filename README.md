# Trendivis

Trendivis is a market research workspace for reviewing technical signals, their inputs, and their historical outcomes. The offline demo includes reproducible synthetic stock and index data for the US and Japan. It provides a dashboard, a filterable signal list, and a detail view with charts, scoring evidence, notification previews, and forward outcomes. The interface supports Japanese and English and light and dark themes.

## Run locally

Use Node.js 24 or later and pnpm 10.34.9.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The first visit seeds fixture runs in local D1 and R2. The dashboard's scan control replays the selected market or both markets. Replaying the same fixture, revision, and ruleset preserves run and signal IDs.

This demo uses loopback access with an explicit fixture flag. External market data, AI requests, and notification delivery are disabled. The chart is bounded by the signal's as-of time. Forward outcomes use the next scheduled session's open and distinguish completed, pending, missing, and censored cases. All displayed prices are synthetic.

## v0.3 analysis

The [analysis workspace](http://127.0.0.1:5173/analysis) adds daily JP and US rankings, saved screens, mock research, and configurable backtests over the synthetic data. Build the local analysis image with `pnpm analysis:build`, then run `pnpm analysis:fixture` while the development server is running. The [analysis worker guide](workers/analysis/README.md) includes the worker setup and reproducible benchmark.

Terminal fixture runs can be previewed and deleted in the operations panel. The deletion workflow requires the run-specific confirmation shown in the preview. It removes that run's private analysis artifacts and restores the prior complete publication when available. Shared raw manifests and normalized Parquet partitions are retained.

## Development checks

```sh
pnpm check
pnpm lint
pnpm test
pnpm exec playwright install chromium
pnpm test:e2e
pnpm build
```

To use an existing Google Chrome installation, run `PLAYWRIGHT_CHANNEL=chrome pnpm test:e2e`. The integration and browser tests start local processes and require loopback networking.

## Repository layout

- `apps/web` contains the SvelteKit interface and same-origin API for Cloudflare Workers.
- `packages/core` calculates indicators, scores, and outcomes without I/O.
- `packages/providers` contains the CSV parser and synthetic US and JP adapters.
- `packages/contracts` defines the shared data types.
- `migrations` contains the fixture metadata schema. Historical bars are stored through the R2 interface.
- `workers/analysis` contains the offline Python feature engine, fixture batch runner, and benchmarks.
