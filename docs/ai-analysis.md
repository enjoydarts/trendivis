# Optional AI analysis

Trendivis can send an analysis request to OpenRouter from a passkey-protected workspace. It builds evidence from a saved market snapshot and displays results with their trading date and supporting observations. The [offline analysis engine](../workers/analysis/README.md) is configured separately.

## Configure the connection

1. Set up the private workspace and its vault key using the [self-hosting guide](self-hosting.md).
2. Sign in and open **AI settings**. Save and enable the OpenRouter connection, then select a supported model and set the budget you want to use.
3. Check whether your data provider allows the selected data to be shared with an external service. Enable external sharing in **AI settings** only if your account permits it. Trendivis also checks saved dataset restrictions when preparing a request.
4. Open an eligible company or market and run an analysis. Review saved results in **Analyses** and usage or costs in **AI costs**.

Trendivis keeps the snapshot used for a run, its result, and the recorded costs. A retry is a separate analysis and can incur an additional provider charge. Some failed or interrupted requests can leave the cost unresolved until usage is reported.

## Scheduled analysis

To opt in, set `AI_MARKET_AUTOMATION=enabled` on the market collection Worker. It needs the same D1, R2, and vault key as the web application. Scheduled and manual runs use the same sharing and budget checks. To pause scheduled runs, set the variable to `disabled`.
