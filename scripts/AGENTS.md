# Scripts

Dev, icons, release verifiers, guardrails, beta tags, and the perf lab. Invoked from `package.json` or CI. Not bundled into the app.

## Files

| File | Role |
|------|------|
| `dev.ts` | Bun: rslib watch, Rsbuild on port 5173, then Electron |
| `dev-server.ts` | `isPortTaken`, `servesGogMeet`: the port checks `dev.ts` uses |
| `generate-calendar-tray-icons.mjs` | Tray PNGs, `build/icon.icns` (macOS `iconutil`), `build/icon.ico` |
| `entrypoint.mjs` | `isMainScript(import.meta.url)`: true when Node started this file, also through a symlink. Every script with a CLI uses it |
| `validate-node.mjs` | Host Node major ≥ 26, then the icon generator |
| `verify-macos-release.mjs` | DMG/ZIP inventory, ZIP blockmaps, `latest-mac.yml`, and the prebuilt Swift helper (exists, architecture, source hash), then signing, stapling, Swift smoke. `--inventory-only` stops before the signing checks, for unsigned builds |
| `macos-release-verifier-*.mjs` | Container, helpers, metadata (feed + blockmaps), natives |
| `swift-helper-package.mjs` | Builds the prebuilt Swift helper for `build/after-pack.cjs`; the verifier uses its paths and hash. Source order, flags and targets repeat `src/main/swift/`, and its test compares them |
| `verify-windows-release.mjs` | NSIS + portable x64/arm64, NSIS blockmaps. `REQUIRE_UPDATER_YML=1` checks `latest.yml`; `GOOGLE_OAUTH_CLIENT_ID` must be in both `app.asar` files when set |
| `verify-release-assets.mjs` | Draft release files against the expected list of both platforms. Workflow-only |
| `release-decision.mjs` | Run, skip, or create the tag for an official release. Workflow-only |
| `windows-latest-yml-verifier.mjs` | Two NSIS entries; primary path is x64 |
| `merge-windows-latest-yml.mjs` | Rebuild `dist/latest.yml` after the sequential arch builds |
| `next-beta-tag.mjs` | `vX.Y.Z-beta.N`, which is `v` + app version. Counts older `-beta-N` tags too. Workflow-only |
| `guardrails-scan.mjs` | `bun run guardrails`. `--self-test` is `guardrails:self-test` |
| `check-swift-package-layout.mjs` | Both Swift sources on disk, and in `files` and `asarUnpack`, each list checked by itself |
| `performance/report.mjs` | Opt-in JSONL → p50/p95 as JSON, `--table` for a table. Exit 1 on bad or empty input |
| `performance/workspace-fingerprint.mjs` | Fixed exclusions. Not a pass/fail gate |
| `performance/measure-*.mjs` | Lab harnesses. `perf:lab` chains google, tray, safe-storage, startup, alert, build |
| `performance/run-native-lab.mjs` | Runs every packaged probe of this system, goes on after a failure, then checks all receipts. `measurement.yml` uses it |
| `performance/helpers/*` | `stats.mjs`, `google-shadow.mjs` (`MAX_PAGES=50`, the same as the app), `packaged-probe.mjs` |

## dev.ts

Shebang `bun`. Exits 1 when port 5173 is taken, before it touches `lib/`. Otherwise cleans `lib/main` and `lib/preload`, waits for both CJS bundles and for the port to serve the popover page, then launches Electron with `VITE_DEV_SERVER_URL`. A watcher or dev server that exits before Electron starts ends the run with 1. SIGINT/SIGTERM kills the children.

The port is `DEV_SERVER_PORT` in `rsbuild.config.ts`. `strictPort` alone is not enough: Rsbuild binds one loopback address, and a server on the other one or on `0.0.0.0` does not collide with it. Keep both addresses in the checks, and do not replace them with a fixed sleep.

## Icons and Node 26

`validate:node` refuses host Node below major 26, then generates icons. `NODE_VALIDATE_SKIP_GENERATE=1` is test-only. Do not hand-edit tray PNGs, `icon.icns`, or `icon.ico`. Host Node 26 is contributor tooling, separate from Electron's runtime and from `engines.node` (`>=20`).

## Perf exits

Packaged probes (`perf:tray`, `perf:alert`, `perf:startup`, `perf:safe-storage`): exit 0 for `blocked`, `ok`, `retained`, and threshold `rejected`. Exit 1 for timeout, crash, missing trace, or harness failure. `perf:google` exits 1 on `rejected` plus `paired-shadow-mismatch`. `perf:build-package` exits 1 only when `GOGMEET_PERF_RUN_BUILD=1` and the build fails.

`packaged-probe.mjs` uses a `gogmeet-perf-probe-` userData directory under tmp, a 90s TERM→KILL, and copies only `gogmeet-perf-trace-v1.jsonl`. Row and byte caps live in `src/main/utils/performance-trace.ts`, not in this launcher. Receipts keep `productChange: "none"`. A `retained` receipt does not authorize a product change.

Fingerprint exclusions are fixed: `.omo/evidence/`, `lib/`, `dist/`, `coverage/` and `node_modules/` at the top of the repository, plus `.eslintcache` there and `*.tsbuildinfo` anywhere. A folder with such a name deeper in the tree, like `src/renderer/lib/`, counts.

## Release

`package.json` owns the official version. Beta jobs rewrite that version in the CI checkout only; the tag points at the untouched `develop` commit. macOS verifier accepts helper exits 0, 2, or 3, requires the dual-source `source.hash`, and rejects an app that did not install its packaged helper. The full check stays strict for unsigned local builds; use `--inventory-only` there. Official Windows artifacts are separate `package:win:x64` and `package:win:arm64` runs plus `merge:windows-latest-yml`.

## Tests

`tests/scripts/` covers validate-node, guardrails scan, the dev-server checks, the Swift helper package, beta tags, the release decision, both release verifiers, latest.yml merge, the release workflows (`workflow-steps.ts` reads them), `build-macOS-dmg.sh`, and `performance-*.test.ts`. Bench fixtures are `calendar-parser-bench-fixtures.test.ts`. `bun run bench:calendar-parser` uses `vitest.bench.config.ts`, outside the workspace.
