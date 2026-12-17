# Contributing to Trendivis

Use Node.js 24 or later and the pnpm version pinned in [package.json](package.json). From the repository root, install dependencies and start the local fixture workspace.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The fixture workspace runs on local D1 and R2. Use synthetic data or mocked provider responses in shared tests and examples. The [self-hosting guide](docs/self-hosting.md) covers owner sign-in and deployment.

## Verify a change

```sh
pnpm check
pnpm lint
pnpm test
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:e2e:insights
pnpm test:e2e:auth
```

On Linux, add `--with-deps` to the Playwright install command if the browser's system dependencies are missing. The browser suites require loopback networking. The passkey suite builds and starts a local Worker, applies migrations to fresh storage, and uses virtual authenticators. Keep local credentials and downloaded market data out of the repository. See the [analysis worker guide](workers/analysis/README.md) for Python engine checks.

In a pull request, describe the user-facing change, how to verify it, and any storage or configuration changes. Update the relevant public guide when changing a setup or workflow. Use [the security policy](SECURITY.md) to report a suspected vulnerability privately.
