# Contributing to Trendivis

Issues and pull requests are welcome. Describe the problem or workflow you want to improve, and include reproducible steps for bugs. Use synthetic data for examples, tests, and screenshots.

## Set up a development environment

Use Node.js 24 or later and the pnpm version pinned in [package.json](package.json). From the repository root, install dependencies and start the local fixture workspace.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The fixture workspace runs on local D1 and R2. Follow the [demo setup](README.md#quick-start) to explore the market research screens, or use the [self-hosting guide](docs/self-hosting.md) to configure owner sign-in. Use mocked provider responses in shared tests.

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

## Submit a pull request

- Keep changes focused, and describe the effect on users and how to verify it.
- Include applicable checks and document changes that affect storage, deployment, or configuration.
- Update relevant public guides when changing a setup or workflow. Keep environment-specific operational records and private test results outside the repository.

Use the [security policy](SECURITY.md) to report a suspected vulnerability privately.
