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

Configure `ANALYSIS_WORKER_KEY` as a distinct installation secret and send it in the request’s `Authorization: Bearer …` header. Use the installation origin and send JSON to the run’s worker endpoints. The worker key authorizes the five commands below. Owner sessions authorize the separate owner endpoints.

All commands use `POST /api/v1/private-analysis/worker/{run}/{action}`.

| Action      | JSON request                                                  | Successful response                                                                      |
| ----------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `claim`     | `{}`                                                          | Run metadata, `leaseToken`, and `leaseExpiresAt`.                                        |
| `input`     | `{leaseToken}`                                                | `{manifestHash, input}` with input in the Python batch runner format.                    |
| `heartbeat` | `{leaseToken}`                                                | `{leaseExpiresAt}` after extending the active lease.                                     |
| `finish`    | `{leaseToken, manifestHash, snapshots, failures, partitions}` | The run after recording its result. Repeat with the same token if the response was lost. |
| `fail`      | `{leaseToken}`                                                | The run after recording the worker failure.                                              |

A claim returns `409` if the run is unavailable. Lease commands return `409` when the lease has expired, been superseded, or is invalid. Keep credentials and downloaded data private. Responses disable caching.
