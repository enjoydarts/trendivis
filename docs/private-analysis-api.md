# Private analysis API

The private analysis API uses the installation’s configured origin and the bars already in private storage. It keeps private runs separate from the fixture workbench.

## Owner requests

Sign in to the installation with a passkey. Send mutations from the same origin. Use a lowercase 64-character run ID in URLs.

| Method and path                            | Request and response                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/private-analysis/runs`        | The latest private runs.                                                                                                                                            |
| `POST /api/v1/private-analysis/runs`       | Send JSON with `instrumentId`, `session` as `YYYY-MM-DD`, and an optional `benchmarkId`. A successful request returns the queued or existing run with status `202`. |
| `GET /api/v1/private-analysis/runs/{run}`  | Returns `{run, result}`. `result` is available for a complete run.                                                                                                  |
| `POST /api/v1/private-analysis/runs/{run}` | Queues a retry for an eligible failed or partial run and returns status `202`.                                                                                      |

An input readiness error can include `preparation` with the number of required and confirmed sessions. Current private inputs use imported J-Quants stocks and ETFs in JPY. An optional benchmark must be an imported Japanese index with confirmed observations for the same sessions.

The owner page at `/market-data/watchlist/analysis` prepares and queues private watchlist runs. These runs have a distinct publication history. Their run IDs work with the same worker commands below.

## Worker requests

Configure `ANALYSIS_WORKER_KEY` as a distinct installation secret and send it in the request’s `Authorization: Bearer …` header. Use the installation origin and send JSON to the worker endpoints. The worker key authorizes discovery and the per-run commands. Owner sessions authorize the separate owner endpoints.

Send `POST /api/v1/private-analysis/worker/claim-next` with `{}` to claim the next ready private watchlist run. A `200` response contains the run and its lease. A `204` response means no watchlist run is ready. The lease then uses the per-run commands below.

All commands use `POST /api/v1/private-analysis/worker/{run}/{action}`.

| Action      | JSON request                                                                                        | Successful response                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `claim`     | `{}`                                                                                                | Run metadata, `leaseToken`, and `leaseExpiresAt`.                                        |
| `input`     | `{leaseToken}`                                                                                      | V1 `{manifestHash, input}` or a v2 watchlist part as described below.                    |
| `heartbeat` | `{leaseToken}`                                                                                      | `{leaseExpiresAt}` after extending the active lease.                                     |
| `part`      | `{leaseToken, manifestHash, partIndex, snapshots, failures, partitions}`                            | V2 `{partIndex}` after committing the part's result.                                     |
| `finish`    | V1 `{leaseToken, manifestHash, snapshots, failures, partitions}` or v2 `{leaseToken, manifestHash}` | The run after recording its result. Repeat with the same token if the response was lost. |
| `fail`      | `{leaseToken}`                                                                                      | The run after recording the worker failure.                                              |

A claim returns `409` if the run is unavailable. Lease commands return `409` when the lease has expired, been superseded, or is invalid. Keep credentials and downloaded data private. Responses disable caching.

### V2 watchlist inputs

Watchlists prepared from six to ten requested symbols use v2. The input response is `{protocol: 2, manifestHash, partCount, part}`. `part` contains the zero-based `index` and the Python batch runner `input`, or is `null` when every part has a result for this attempt. Submit results to `part`, fetch the next input, and call `finish` when the last part is saved. A repeated part submission acknowledges the first committed result for that part. A replacement lease keeps successful results and takes the unfinished or failed parts. The complete run ranks all eligible symbols together.
