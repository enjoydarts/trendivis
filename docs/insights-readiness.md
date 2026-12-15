# Insights v1.1 readiness notes

P0 repository review for the proposed JP/US insights experience. This records code and configuration only. No provider account, remote database, contract, backup, or live resource was accessed.

## Collection and storage at P0

- **Japan:** `packages/providers` has a J-Quants V2 adapter for dated master pages, daily bars, and TOPIX. The scheduled scan stores master and price page artifacts in private R2, with cursors, page hashes, timestamps, status, and indexed symbol entries in D1. A scan is considered complete only when both phases and page indexing finish. Relevant code is in `market-jquants-scan.ts`, `market-jquants-page-store.ts`, `market-daily-scans.ts`; schema is migrations `014`, `016`, `018`.
- **US:** EODHD supports per-symbol EOD history and split observations. Scheduled US daily collection freezes the configured watchlist and fetches those symbols. It does not acquire or preserve a dated NYSE/Nasdaq full-universe listing. Relevant code is `market-eodhd-scan.ts`, `market-daily-dispatch.ts`, `eodhd.ts`; scan state is migration `014`.
- **Imported prices:** D1 stores instrument metadata, import jobs, revision identities, observation times, and R2 artifact references (`010_market_import.sql`). Bars are separate immutable revisions with availability/observation ordering. J-Quants dated capture pages and EODHD split revisions also preserve provider observations. Provider keys are AES-256-GCM encrypted in D1 (`009_market_credentials.sql`, `market-vault.ts`). Request budgets and reservations exist (`011`, `017`).
- **Runtime state:** checked-in Worker configs set scheduled acquisition modes to `disabled` and point to local fixture resources. The repository cannot establish whether a private hosted installation has populated data or what its contract permits.

## Reuse for v1.1 P2/P3

- Reuse the J-Quants pagination, date checks, raw page archive, indexing, daily scan checkpoints/recovery, request budgeting, price revision selection, and TOPIX storage for JP price/universe ingestion. Confirm actual required master fields and existing archive coverage before deriving a new eligible universe. Existing imports do not prove that all required listing classifications or financial fields are retained.
- Reuse EODHD adapter request accounting, instrument normalization, daily price import, split history and per-symbol watchlist worker for US individual prices and corporate actions. The market-wide US listing snapshot, common-stock/venue/currency filters, bulk dated EOD/split/dividend collection, dividend event history, and USD/JPY series are absent from the current collection path.
- Existing JP acquisition is whole-market by dated master/prices, but there is no v1.1 snapshot model or daily aggregate for coverage, price breadth, six goal checks, comparable-company medians, evidence, or saved-company condition changes. Provider adapters currently center on bars and instruments. J-Quants valuation and financial summaries and SEC submissions/company facts are not present as ingestion paths.
- `packages/core` indicators and the Python worker's 301-session analysis are reusable for technical detail where their input requirements match. They do not implement the v1.1 fundamental filters or market breadth. Existing US analysis is for explicitly imported instruments and requires verified split coverage.

## Contract, backup, and erasure readiness

- Before live-data rollout, record the actual provider plan, covered endpoints, retention/deletion obligations, allowed private display/use, rate limits, and permitted backup handling. The repository documents provider-specific limits and private-use boundaries, but does not reveal the account's current plan or permissions. Do not treat a successful API response as proof that full-market use is covered.
- Self-hosting instructions require private D1 and non-public R2, and say to back up both before remote migrations while keeping the vault key separately. They do not specify a tested provider-specific backup expiry or selective restore/erasure workflow.
- Existing private-analysis retention deletes tracked run-owned artifacts in bounded, resumable cleanup with tombstones/guards. That is scoped to private analysis runs and does not erase provider market archives or backups.
- For v1.1, first inventory provider-owned rows and R2 objects plus replicas, exports, queues, and backups. Implement an owner-confirmed, provider-scoped purge with counts and an audit record, then verify object and row absence and perform a restore drill proving purged data cannot return. Keep separate-provider data intact. Do not claim contractual erasure readiness until this is tested against the actual hosting and backup setup.

## P0 outcome

JP has reusable whole-market price capture foundations. US currently has watchlist-level collection only. Neither market has the v1.1 insight snapshots, financial ingestion, evidence/search aggregates, or saved-insight model. Provider contract status, live storage contents, and backup/restore behavior remain unverified and require operator access before P2/P3 live-data use.

## Owner archive workflow

Apply the current D1 migrations and set `INSIGHTS_MODE=private` on the passkey-enabled web app and the market scan Worker. Give both processes the same private D1 and R2 bindings and vault key. Set the scan Worker `MARKET_SCAN_MODE=live` for both markets, or `jquants` or `eodhd` for a single market. Set the corresponding provider keys and request budgets in the signed-in app. Bind `US_INSIGHTS` to the same queue on the web app and scan Worker, with its consumer on the scan Worker.

- Japan publishes automatically after a completed J-Quants live scan. To initialize historical data, set `MARKET_BACKFILL_MODE=live` and `INSIGHTS_JP_HISTORY_BOOTSTRAP=enabled` on the market scan Worker. It creates a resumable plan for the year leading up to the latest completed daily session. The recovery cron refreshes the latest Japanese snapshot as its historical price window fills. Owners can monitor or pause the plan from Market data → Historical backfill.
- By default, the US freezes all eligible USD common stocks listed on NYSE or Nasdaq from EODHD and initializes up to a year of daily prices and split events per symbol. Subsequent updates collect each trading day's new prices and preserve earlier captures. The split endpoint is called for new symbols, changes in the raw-to-adjusted closing price ratio, or uncertain adjustment data. The queued worker resumes from the frozen roster after interruptions and follows both provider and app limits. A completed capture publishes the last 65 trading sessions into Insights for recent market calculations. The active progress is shown on `/today`. [EODHD historical prices](https://eodhd.com/financial-apis/api-for-historical-data-and-volumes) · [EODHD API limits](https://eodhd.com/financial-apis/api-limits)
- For an account with bulk access, set `INSIGHTS_EODHD_MODE=bulk` on the web app and market scan Worker. For the next session after initial history is complete, it fetches the roster, that session's Bulk EOD prices and splits, and USD/JPY, using 202 EODHD request units in the normal path. The current daily scheduler makes that US session eligible 18 hours after the exchange closes. The session feed is cached while its symbols are applied to the existing archive. An empty price feed is retried before that session can be published. New symbols and gaps in the completed archive can require individual backfill requests. [EODHD bulk pricing and splits](https://eodhd.com/financial-apis/bulk-api-eod-splits-dividends)
- Set `INSIGHTS_US_LIVE_MODE=enabled` on the web app and market scan Worker to collect delayed US quotes with Bulk Live. The `*/15 * * * *` cron runs only within US regular sessions, from 15 minutes after the opening auction through the close. It respects holidays and scheduled early closes. A normal session takes 26 exchange-wide requests, using 2,600 EODHD units. Observations are stored separately from confirmed daily closes, and the private overview shows quote and collection timestamps. [EODHD Bulk Live API](https://eodhd.com/financial-apis/bulk-for-live-ohlcv-stock-prices-api-us-exchanges-only)
- Each market advances independently after publication. Failed or older captures leave the latest completed version available. Private and demo saved companies use separate namespaces.
- A signed-in owner lands on `/today`. Discovery, company details, saved cards, and per-company price analysis read completed snapshots and locally archived prices. A whole-market snapshot remains the primary source even if a narrower import is newer. Earlier snapshots remain addressable by ID, and indexed profiles can still open after a security leaves the latest roster. The original workbench is reachable through `/?legacy=1` when fixture mode is enabled.
- Search uses a checksum-verified catalog that omits chart data. Company detail loads the relevant chart shard separately. Each market shows its own results and data availability, including which selected conditions could not be evaluated and the exact result count after removing one condition. Stored-price analysis shows the archived date range, price basis, and gaps. US archive data contains closing prices and volume only.
- Daily price history has no age-based expiry. Japanese daily scans retain their original dated price pages. Each US capture retains its dated source object, and the company page can read older captures by security ID. Open the price chart on a company page and select a year and month to see stored prices. Keep the private history bucket and database together when backing up or moving an installation.
- In live scan mode the daily Worker checks for the following year's official calendars each December. It stores validated calendars in D1, retries unsuccessful downloads on the next daily run, and refreshes stored current-year calendars periodically. The bundled 2025–2027 calendar remains available if the first refresh fails. A saved calendar is used for scheduled collection, including US early closes. [J-Quants trading calendar](https://jpx-jquants.com/en/spec/mkt-cal) · [NYSE hours and calendars](https://www.nyse.com/trade/hours-calendars)
- To display company logos, open Data connections (`/connections`) as the signed-in owner and save a Logo.dev publishable `pk_` key in the Logo.dev section. The same screen lets you replace or remove the key. Companies with no available logo display a monogram. [Logo.dev image API](https://docs.logo.dev/logo-images/introduction)

### Legacy US capture format

Use ISO calendar dates and UTC observation timestamps. The following example contains fictional data.

```json
{
	"version": 1,
	"session": "2026-11-27",
	"historyFrom": "2026-11-25",
	"cutoff": "2026-11-27T18:30:00Z",
	"listings": [
		{
			"securityId": "archive-security-42",
			"symbol": "EXAM",
			"name": "Example Company",
			"venue": "NYSE",
			"product": "common_stock",
			"currency": "USD",
			"sic": "3569"
		}
	],
	"prices": [
		{
			"securityId": "archive-security-42",
			"bars": [
				["2026-11-25", 480, 300],
				["2026-11-27", 120, 400]
			],
			"splitsFrom": "2026-11-25",
			"splits": [{ "session": "2026-11-27", "priceFactor": 0.25 }]
		}
	],
	"fx": {
		"pair": "USDJPY",
		"date": "2026-11-27",
		"observedAt": "2026-11-27T18:20:00Z",
		"rate": 150,
		"revisionId": "example-rate-1"
	}
}
```

The upload limit is 8 MiB and the history window covers at most 65 trading sessions. Price rows contain the session, unadjusted close, and traded volume. A security ID identifies a particular listing across captures. Use distinct IDs for different share classes and for tickers assigned to a new security. Only USD common shares listed on NYSE or Nasdaq are used. Give a `splitsFrom` date only for a verified, complete split history through the snapshot session. Split factors multiply earlier raw closes. Missing volume or prices leave the daily value unavailable. An absent or stale FX rate leaves yen conversion unavailable.

Financial statements, dividend collection, and provider-specific erasure verification remain pending. Complete the source and backup checks in this document before operational use with real data.
