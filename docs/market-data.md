# Market data and coverage

Trendivis uses synthetic fixtures for its local preview. In a private installation, the workspace reads prices and snapshots saved by the owner. Available markets, instruments, and history depend on the provider connection, the account's coverage, and which collection jobs have completed.

| Source    | Coverage in Trendivis                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| J-Quants  | Japanese listed equities, daily prices, and TOPIX. The optional broader index feed requires access to the provider's general index daily-bars endpoint. |
| EODHD     | Eligible US equities and ETFs, an exchange-wide index feed, and currency observations used for yen conversions.                                         |
| Owner CSV | Daily prices for instruments in the configured Japanese or US market, with an explicitly declared adjustment basis.                                     |

Open **Market Data → Market indices** to search the saved index feed and open daily, weekly, or monthly charts. The index chart uses the provider's saved observations. For a series without full OHLC data, it plots the available closing values. Index prices are shown in points.

**Discover** searches published Japanese and US equity snapshots. The collection status shows which trading sessions are available. Filter availability depends on whether the current snapshot has the required inputs. Separate snapshots can represent different market dates because Japan and the US have different trading calendars and close times.

## Collection and storage

- The collection Worker uses exchange calendars and configured request budgets. Backfill jobs keep checkpoints so a retry can continue from saved work.
- D1 holds metadata, capture references, and job progress. A private R2 bucket holds archived inputs and prepared chart histories. Index histories are grouped by instrument during preparation and read from storage when you open a chart.
- Trendivis tracks the observation time separately from the trading date. Point-in-time analysis uses only the data available to the original decision.

Use the [self-hosting guide](self-hosting.md) to configure data collection and [technical indicator definitions](technical-indicators.md) to understand chart calculations. Provider data is governed by its own terms. Check your account's coverage and permissions before collecting or sharing it. [J-Quants data coverage](https://jpx-jquants.com/en/spec/data-spec) · [EODHD product plans](https://eodhd.com/help/plans)
