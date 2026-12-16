# Trendivis related news import

Trendivis has no confirmed Sifto API, authentication method, or response contract. The adapter therefore stays disabled until an approved read-only contract is documented. No Sifto endpoint is inferred or called.

## Local JSON import

An owner may prepare a UTF-8 JSON array using the internal shape below. Preview validates the file before persistence. Files are limited to 1 MiB and 500 rows. Invalid rows are reported with their zero-based row index. The caller must retain `observedAt` as the actual local import time. Late imports remain later information and cannot become historical forecast evidence.

Only HTTPS URLs without embedded credentials are accepted. Article URLs are display-only and are never fetched by the server. Entity associations require explicit instrument IDs. Matching by ticker or general words is not supported. Related items are deduplicated by normalized URL, scoped to the exact instrument, sorted with decision-time eligible reports first, and limited to three.

## Future adapter requirements

Any Sifto adapter must use a documented, approved read-only API, fixed HTTPS origin, read-only credentials, timeout, and cache. The provider contract is `RelatedNewsProvider.search({ market, instrumentId, from, to })`. News is contextual reporting only. It is excluded from price rules, AI input, and external notifications.

Disable the provider to stop news independently. Existing price, observation, and review flows must remain usable.
