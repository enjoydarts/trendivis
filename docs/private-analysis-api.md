# Authenticated analysis API

This reference is for developers integrating the offline analysis runner with a self-hosted Trendivis installation. Owner endpoints require an authenticated passkey session. The runner uses its own configured credential. Both operate on bars already saved in the installation's private storage.

For installation requirements and the command-line workflow, see the [offline analysis worker guide](../workers/analysis/README.md) and [self-hosting guide](self-hosting.md).

## Owner requests

Sign in to the installation with a passkey. Send mutations from the same origin. Use a lowercase 64-character run ID in URLs.

| Method and path                                   | Request and response                                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/private-analysis/runs`               | The latest private runs.                                                                                                                                            |
| `POST /api/v1/private-analysis/runs`              | Send JSON with `instrumentId`, `session` as `YYYY-MM-DD`, and an optional `benchmarkId`. A successful request returns the queued or existing run with status `202`. |
| `GET /api/v1/private-analysis/runs/{run}`         | Returns `{run, result}`. `result` is available for a complete run.                                                                                                  |
| `POST /api/v1/private-analysis/runs/{run}`        | Queues a retry for an eligible failed or partial run and returns status `202`.                                                                                      |
| `GET /api/v1/private-analysis/watchlist/rankings` | Returns a page of published Japanese watchlist rankings.                                                                                                            |

An input readiness error can include `preparation` with the number of required and confirmed sessions. Private runs accept saved J-Quants stocks and ETFs in JPY or EODHD stocks and ETFs in USD. A benchmark must be a saved index in the same market and currency with confirmed observations for the same 301 trading sessions. Use `jquants:TOPIX` for TOPIX, `eodhd:INDX:SOX` for SOX, or `eodhd:INDX:GSPC` for the S&P 500.

Confirm a covering split observation on the owner’s US analysis page before queueing. The US input manifest fixes the observation, its confirmation and the selected price versions. Available price and relative-strength indicators are published for the run. A completed result can have excluded scores, with an eligibility reason such as `volume_unavailable`. [US prices and split coverage](../workers/analysis/README.md#analyze-a-saved-us-stock-or-etf)

The owner page at `/market-data/watchlist/analysis` prepares and queues private watchlist runs. These runs have a distinct publication history. Their run IDs work with the same worker commands below.

Open the Run journal from that page to see the current JP watchlist publication and browse recent private runs by status. Run details include input and execution timestamps, version, attempt and result counts, and saved failure reasons. The retry action uses the existing backoff and opens the same run in the journal.

### Published watchlist rankings

Send `GET /api/v1/private-analysis/watchlist/rankings` to the configured installation origin with a signed-in owner session. This endpoint serves the Japanese watchlist (`JP`).

| Query parameter | Values and defaults                                                                  |
| --------------- | ------------------------------------------------------------------------------------ |
| `date`          | Trading date as `YYYY-MM-DD`. Omit it to start at the latest publication.            |
| `direction`     | `all`, `bull`, `bear`, or `conflict`. Defaults to `all`.                             |
| `limit`         | Number of rows from 1 to 100. Defaults to 50.                                        |
| `cursor`        | Opaque continuation value returned by the previous page. Omit it for the first page. |

```http
GET /api/v1/private-analysis/watchlist/rankings?date=2026-12-04&direction=bull&limit=25
```

A successful response returns `{items, meta, cursor}`. Each item contains the `instrument` and its `ranking`. The ranking keeps its original overall rank when filtered. Metadata describes the whole publication and contains `runKey`, `market`, `session`, `asOf`, `dataRevision`, `featureVersion`, `strategyVersion`, `eligibleCount`, `candidateCount`, `publishedAt`, and `stale`. Here, `asOf` is the input cutoff and `dataRevision` is the input manifest hash. If there is no publication for the first request, the response has an empty `items` array and `null` for `meta` and `cursor`.

For the next page, URL-encode the returned cursor and keep the same direction. The cursor stays pinned to its publication even if a newer run is published. A supplied `date` must match the pinned run's trading date. An invalid or mismatched cursor returns status `400`. A `null` cursor means there are no more rows.

Newly indexed V2 publications are read from D1. Publications without an index, including older runs, use the exact pinned R2 snapshot. A ready index becomes readable through this endpoint when its run completes and is published.

The owner page shows 25 ranking rows at a time. Its previous and next links keep the publication, date, and direction fixed. For a V2 publication with a compact header, the page reads the header, ranking rows, and up to 50 exclusion reasons from D1. Mock research and notification admission read the selected instrument's verified ranked shard. The research shortlist preserves the strategy's grade ordering and excludes candidates that fail evidence validation. Notification admission keeps the evidence from the event's first publication and checks the current publication when saving its decision. Older publications continue to use their pinned snapshots.

The virtual outcome table displays up to 25 events with all four evaluation horizons for each event. Its own page controls keep the selected publication and ranking selection, including after a manual update. The update button reflects pending horizons anywhere in the publication.

### Historical roster

Open Historical roster at `/market-data/watchlist/analysis/universe` as the signed-in owner. Select a Japanese trading date and a cutoff in Japan time. The page uses the master from that exact captured J-Quants scan if the saved scan is complete and indexed and the recorded completion and page observations fall within the cutoff. Its counts and pages retain master entries with no stored daily price, alongside entries outside the supported assets. An unavailable result means the archive does not establish the roster for that date and cutoff. An absent code or price does not establish a delisting or trading halt.

### Historical replay inputs

As the signed-in owner, follow **Prepare historical input** from Historical roster. Select a Japanese trading date, a decision cutoff in Japan time, and up to five J-Quants codes. The cutoff must be at least 90 minutes after that session's close and precede the following trading session's open. Replay requires the exact day's completed and indexed J-Quants scan, with a post-save witness recorded by the cutoff. The witness pins the ordered capture pages and their checksums. Captures recovered later are witnessed when verified.

The saved frame shows progress and which series are eligible. Use **Continue preparation** to advance its bounded reads of the stored archive. Long histories resume from the sessions already checked. Each eligible series needs 301 verified trading sessions ending on the selected date. The benchmark is TOPIX, whose history comes from a separately saved and witnessed index import. The daily equity scan supplies the dated roster and equity prices. The cutoff applies to every price version and its post-save witness. The frame reports why a series could not be prepared. Preparation makes no provider or AI requests.

After TOPIX and at least one stock qualify, the owner can download the fixed batch-worker input from the saved frame or `GET /api/v1/private-analysis/historical-input/{frame}`. The endpoint requires a passkey session and marks the response private and non-cacheable. The saved frame pins the price versions and publishable decision time independently of later archive changes. Its input can be read by the local analysis worker.

### Replay saved inputs locally

Use the owner export to download at least two consecutive JP trading sessions. Keep each `jp-replay-<id>.json` filename and pass the files in trading-date order. Each frame supplies its own validated decision cutoff, TOPIX history, and one to five eligible stocks or ETFs selected for that date.

From the repository root, build the local image with `pnpm analysis:build`. With the saved file paths in `prior_frame` and `current_frame`, run the command below. For longer replays, append the remaining paths in date order. Use `--image` to select a different local analysis image.

```sh
pnpm analysis:historical "$prior_frame" "$current_frame" > replay.json
```

The command pins the local Docker image by ID and runs with networking disabled. It reads the saved exports and writes the replay JSON to standard output. The JSON records the worker image ID, feature and strategy versions, each frame and its preceding frame when available, the selected roster, scores, ranks, and events. Each frame's ID comes from its filename, and a SHA-256 digest identifies the input bytes. Ranks and events describe the selected roster for that date.

### Evaluate archived signals locally

To evaluate outcomes, supply the inclusive Japanese trading-date range and a UTC label cutoff. Pass the frame immediately preceding the decision window, every frame inside it, and any available consecutive frames through the label period. The decision window supports up to 60 trading sessions.

```sh
pnpm analysis:historical --decision-from 2026-11-10 --decision-through 2026-11-10 \
  --label-as-of 2026-11-18T08:00:00Z \
  "$prior_frame" "$decision_frame" "$label_frame" > archived-outcomes.json
```

Append intermediate and later export paths in chronological order to cover longer holdings. The version 2 report evaluates the first observable occurrence of each signal in the supplied sequence. It uses the next trading open and checks outcomes after 1, 5, 20, and 60 trading sessions. Each horizon takes the stock and TOPIX prices from the earliest eligible frame that covers the full holding period. The report records the individual decision and label frame, their input digests, the exchange calendar digest, and the software versions.

Missing price paths, pending labels, and unevaluable executions have distinct results. The archive can establish observations only for its selected roster and cutoffs. The report uses zero transaction costs and slippage and leaves the signal-date close-to-close metric empty. Keep the export files and generated report private. File validation and input digests establish what the command evaluated. Use owner exports from an installation you trust.

### Historical replay in the fixture workbench

On a completed fixture run in `/analysis`, select **Use dated synthetic roster** before evaluating the backtest. The equivalent request is `POST /api/v1/analysis/backtests` with the fixture `runKey` and `historicalUniverse: true`. It preserves the run's frozen feature inputs and models documented removals from the synthetic universe. Each trading day's ranks use that day's roster and available inputs. Rank-based crossings use the preceding trading day's independently calculated ranks. The evaluation flags holding periods that reach a modeled delisting, while retaining evaluable earlier horizons. The result links to a saved fixture report, including the synthetic roster and configuration version.

### Chronological holdout in the fixture workbench

Select **Chronological holdout** on a completed run to evaluate the dated synthetic roster in training, validation, and test periods. Choose trading dates for the validation and test starts or use the defaults, which split the available decision sessions into approximate thirds. Set the number of trading sessions kept between periods and the minimum score for the scored cohort. The defaults are two sessions and a score of 60. The strategy and trading assumptions are fixed across all three periods.

Each period uses the later of a signal's observable time and first publication time when assigning decisions. The training and validation results use prices available before their respective embargo starts. A planned exit that reaches that boundary is purged for its own holding period. The saved report compares all triggers and the scored subset at 1, 5, 20, and 60 sessions. It shows purged and pending outcomes alongside completed, unfilled, missing, and censored outcomes. A long horizon can have zero completed observations in a short fixture run.

For API clients, include a `holdout` object with optional `validationFrom`, `testFrom`, `embargoSessions`, and `scoreThreshold` in `POST /api/v1/analysis/backtests`. An empty object uses the defaults. The response includes `report.holdout` and a saved report ID that pins the effective dates, costs, and evaluation settings. **Saved holdout runs** lists the variants evaluated for the selected fixture run. The same list is available at `GET /api/v1/analysis/backtests?runKey={run}`. Pass its `older` value as `before` to see earlier variants.

### Prospective signal comparison

Open Signal comparison at `/market-data/watchlist/analysis/cohorts` as the signed-in owner. Choose the first-publication date range and the results cutoff in Japan time. The range and cutoff are inclusive. The report takes each Japanese watchlist event once at its first publication, with its original direction and event score. It compares all matching triggers, the subset that reached the score threshold, and the scored events that also have qualifying offline mock reviews. Events with no original score stay in the baseline.

The offline mock cohort requires a supportive review of the original publication with the same signal cited in both language outputs. A D1 witness is recorded after the new review has been saved. The witness must be visible by the report cutoff and strictly earlier than the intended JP opening used for the outcome evaluation. The report counts timely supportive and other reviews, late reviews, unverified entry times, and events without a verified review. Old reviews without a timing witness remain readable. If recording the witness is interrupted, the owner can retry it through the review action without using a second review allowance. The mock assesses the offline workflow using technical evidence already available to the score. Earlier saved comparisons remain readable with their original two cohorts.

For each cohort at 1, 5, 20, and 60 trading sessions, the report counts completed, pending, missing, unfilled, and censored outcomes. It reports coverage and modeled net directional returns from the saved next-open outcomes. Round-trip cost and slippage in basis points are deducted from returns and directional TOPIX excess. TOPIX excess and the descriptive signal-close return each have their own sample count. The positive rate and favorable and adverse excursions use the gross directional values. Bearish observations describe price direction. The statistics can include overlapping events.

Reports use the stored evaluation only when it was available by the selected cutoff. The saved link pins the settings and source evidence, and retains the same numbers when later results arrive. Reduce the date range or select a direction if the filter matches more than 5,000 events. The comparison reads local storage and makes no provider or AI requests.

### Performance by rule

In a saved **Signal comparison**, use **Performance** to choose a rule and a holding period. The three groups use the same saved signal roster, evaluation cutoff, score threshold and costs as the comparison. The reviewed group uses the saved supportive offline mock evidence with verified pre-entry timing. Older sources without that evidence show the reviewed group as unavailable.

The return distribution displays the median and 25th–75th percentile range alongside sample size and outcome coverage. Monthly results group signals by their original first-publication month in Japan time. Each month reports mean net return and directional TOPIX excess with the sample count for each measure. Empty measures appear as gaps. The monthly values summarize signals, including signals with overlapping holding periods.

### Chronological holdout for saved comparisons

Open a saved Signal comparison and use **Chronological holdout**. Select the first trading dates for validation and test, or use the defaults, and choose a gap in trading sessions. The split inherits the saved publication range, direction, score threshold, costs, and outcome cutoff. It uses the earliest executable open recorded for each signal and checks that the publication was witnessed before that open. Older evidence without a witness is counted under unverified publications. An outcome with a missing or late witness stays pending at the applicable cutoff.

The training and validation periods purge any horizon whose planned exit reaches the next gap. The report compares all verified triggers, the scored subset, and scored signals with a qualifying pre-entry offline mock review. The results show the evidence coverage, purged and pending counts, net returns, and benchmark excess for 1, 5, 20, and 60 trading sessions. Saved holdout runs pin the comparison source, calendar, and settings. Reopen a saved variant from the same comparison to see its original results.

### Walk-forward evaluation for saved comparisons

Open an owner **Signal comparison** that covers at least 182 Japanese trading sessions. Use **Save walk-forward plan** to pin the comparison source, exchange calendar, fixed rules, and evaluation windows. Use **Evaluate saved plan** to produce and save the report. If the comparison uses a previous evidence format, run it again from the same settings to create a current-format comparison.

Each fold has 120 training sessions, a two-session gap, and 20 forward decision sessions. The report pools decisions across the validation folds once each and shows the final 20-session test separately. All folds inherit the comparison's scoring, cost, and slippage settings. This is a historical evaluation of fixed rules. Its saved plan records when those rules were frozen for evaluation.

Training statistics use labels witnessed before that fold's gap opens. Forward statistics use labels witnessed by the parent comparison's selected cutoff. Later 20- or 60-session labels can contribute to performance after the forward decision window has closed. Holding periods can overlap. The report shows signal counts, coverage, modeled returns and benchmark excess alongside unavailable evidence.

### Remove an unpublished private run

Open a failed or partial private run from the watchlist run journal or its instrument's analysis page. **Run retention** previews the run, its deletion eligibility and its artifact tracking coverage. Confirm the displayed run ID with a fresh passkey session. The confirmation removes the job metadata and saves a permanent audit entry at the same address.

Use **Continue cleanup** to process any remaining run-owned artifacts. Cleanup records progress in bounded batches and resumes from the saved audit entry. It deletes keys with acknowledged uploads and retains a zero-byte guard at each key that had an unsettled write when the run was removed. The guard prevents late uploads from restoring the content. Runs created before artifact tracking have a metadata-only result and retain their stored objects.

Published results, research evidence, signals, their subsequent outcomes and receipts, shared market data, and analysis inputs are protected. The preview and confirmation check the same run and instrument scope, and require confirmation again if the job or its references change.

## Worker requests

Configure `ANALYSIS_WORKER_KEY` as a distinct installation secret and send it in the request’s `Authorization: Bearer …` header. Use the installation origin and send JSON to the worker endpoints. The worker key authorizes discovery and the per-run commands. Owner sessions authorize the separate owner endpoints.

Send `POST /api/v1/private-analysis/worker/claim-next` with `{}` to claim the next ready private watchlist run. A `200` response contains the run and its lease. A `204` response means no watchlist run is ready. The lease then uses the per-run commands below.

All commands use `POST /api/v1/private-analysis/worker/{run}/{action}`.

| Action      | JSON request                                                                                                                                        | Successful response                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `claim`     | `{}`                                                                                                                                                | Run metadata, `leaseToken`, and `leaseExpiresAt`.                                                         |
| `input`     | `{leaseToken}`                                                                                                                                      | V1 `{manifestHash, input}` or a v2 watchlist part as described below.                                     |
| `heartbeat` | `{leaseToken}`                                                                                                                                      | `{leaseExpiresAt}` after extending the active lease.                                                      |
| `part`      | `{leaseToken, manifestHash, partIndex, snapshots, failures, partitions}`                                                                            | V2 `{partIndex}` after committing the part's result.                                                      |
| `finish`    | V1 `{leaseToken, manifestHash, snapshots, failures, partitions}` or V2 `{leaseToken, manifestHash}`. V2 can also set `finalization: 'incremental'`. | Status `200` with the run at completion, or status `202` with V2 incremental progress as described below. |
| `fail`      | `{leaseToken}`                                                                                                                                      | The run after recording the worker failure.                                                               |

A claim returns `409` if the run is unavailable. Lease commands return `409` when the lease has expired, been superseded, or is invalid. Keep credentials and downloaded data private. Responses disable caching.

### V2 watchlist inputs

Watchlists prepared from six to 100 requested symbols use v2. The input response is `{protocol: 2, manifestHash, partCount, part}`. `part` contains the zero-based `index` and the Python batch runner `input`, or is `null` when every part has a result for this attempt. Submit results to `part`, fetch the next input, and call `finish` when the last part is saved. A repeated part submission acknowledges the first committed result for that part. A replacement lease keeps successful results and takes the unfinished or failed parts. Once all parts succeed, the server materializes the current and prior ranks across the full eligible set. It stores finalized part results separately in R2 and reuses them if finalization resumes. Receipt and ranked-part reads run in groups of at most four. Partial runs keep the previous complete watchlist publication.

### V2 incremental finalization

After saving the parts, send `{leaseToken, manifestHash, finalization: 'incremental'}` to `finish` to opt in. The legacy V2 request without `finalization` and the V1 request still return the run with status `200` after processing finishes.

An incremental request can persist a group of up to four parts before returning status `202` with `{state: 'finalizing', phase, manifestHash, partCount, completedParts}`. The phase is `rank_inputs` while recording rank inputs or `ranked_shards` while saving ranked results. `completedParts` counts all durable parts in that phase, including parts saved by earlier requests. The count can change when the phase changes. Keep calling `finish` with the same body after every `202`, even when `completedParts` equals `partCount`. A `200` response contains the terminal run after publication or a partial calculation.

The terminal request for a fully successful V2 run seals the indexes and writes a small publication descriptor. D1 records the run, its publication pointer, first-published signals, and outcome links in the same transaction. The ranked shards in R2 remain the source of instrument evidence.

Include `partialSummary: true` in the incremental request to opt in to compact partial completion. The worker can return `202` with phase `partial_summary` while it fills missing outcome summaries for up to four receipts per request. This is a standalone phase for an attempt that has failures. Continue with the same manifest and lease until the terminal `200`. The returned run includes exact completed and failed counts and the per-symbol failure reasons. Its candidate count is zero, and the prior complete publication remains visible. Earlier runner versions can continue using their existing finish request.

Send `heartbeat` to keep the lease active during finalization. If a response is lost, repeat `finish` with the same token to continue from persisted progress or retrieve the terminal run. If the lease expires before finalization finishes, claim a replacement lease and continue with its token. Successful parts and persisted finalization progress are reused.
