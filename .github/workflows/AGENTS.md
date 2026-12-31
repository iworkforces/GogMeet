# GitHub Workflows

CI/release automation for the Electron app (macOS + Windows). Keep workflow behavior aligned with `package.json`, `.nvmrc` (Node **26**), `scripts/validate-node.mjs`, and packaging guidance in `build/AGENTS.md`. Host package manager: Bun (`packageManager: bun@1.5.0`). Typecheck in CI uses `@typescript/native` via `bun run typecheck`.

## Files

| File | Role |
| --- | --- |
| `pr-check.yml` | PR/push validation on `develop` and `main`: quality gates on macOS + Windows, full and changed-source coverage, and Node 26 icon-drift validation (mac only). |
| `release.yml` | A `main` push creates `v${package.json.version}` when missing and, in that same run, packages `release-mac` / `release-win` and publishes one GitHub Release. Pushed `vX.Y.Z` tags do the same. Published versions are skipped. |
| `beta-release.yml` | Push to `develop` (e.g. after PR merge): parallel **mac + Windows** packaging into one **GitHub pre-release** with an auto-incremented beta tag. |
| `measurement.yml` | Weekly (Mon 06:00 UTC) + `workflow_dispatch` measurement lab: synthetic harnesses on macOS/Windows; does **not** ship product changes or gate PRs. |

## PR Check

- `check` matrix: `macos-latest` and `windows-latest` (K31 — no `windows-11-arm`; arm64 Windows packages are cross-built later on x64 runners).
- Defaults to `shell: bash` so changed-files scripts stay portable on Windows runners.
- Before checkout, sets `core.autocrlf=false` / `core.eol=lf` so Windows runners keep LF. Pair with repo-root `.gitattributes` (`* text=auto eol=lf`). Prettier is `endOfLine: "lf"`; without this, only `windows-latest` fails `bun run lint` with Delete `␍`.
- Uses pinned `actions/checkout` and `oven-sh/setup-bun` SHAs; keep pins intentional when upgrading.
- The `check` checkout uses `fetch-depth: 0` so a PR can compare with `github.event.pull_request.base.sha` and a push can compare with `github.event.before`. For an initial push with GitHub's all-zero `before` SHA, it resolves `HEAD^` and reuses that resolved base for changed-source coverage.
- `check` runs `bun install --frozen-lockfile`, `bun run lint`, `bun run format:check`, `bun run typecheck`, **`bun run guardrails`**, **`bun run guardrails:tests`**, **`bun run check:swift-package-layout`**, `bun run build`, and one `bun run test:coverage`.
- It lists added, copied, modified, and renamed `src/**/*.ts` files. When the list is nonempty, it runs related tests and a separate text coverage report with Vitest `--coverage.changed`. That report step **disables every percentage floor** (`--coverage.thresholds=false`; zeroing the four overall ones would leave the floors per area on). The floors apply to the full `test:coverage` step.
- `validate-node` remains **macos-latest only** (iconutil / icns). Sets up Bun plus Node from `.nvmrc` (currently 26), runs `bun run validate:node`, then `git diff --exit-code` for icon drift including `build/icon.ico` and Windows tray PNGs.

## Beta Release (`develop`)

- Triggers on every push to `develop` (including PR merges). Concurrency group `beta-release-${{ github.ref }}` serializes runs so beta numbers do not collide.
- **`prepare`** (`ubuntu-latest`): compute the next tag `v${base}-beta.N`, which is `v` plus the app version; create and push the annotated tag on the develop tip. It counts older `v${base}-beta-N` tags too. electron-updater reads the channel from the tag, so keep the dot form.
- **`beta-mac`** (`macos-latest`, needs prepare): temporarily set `package.json` version to the beta app version; `package:mac` signed when Apple secrets are complete else `CSC_IDENTITY_AUTO_DISCOVERY=false`; every build runs `verify:macos-release --inventory-only`, the signed path also the full `verify:macos-release`.
- **`beta-win`** (`windows-latest`, needs prepare): same version bump; optional `WIN_CSC_*` → `CSC_*` (unsigned dogfood if absent, K30); sequential `package:win:x64` then `package:win:arm64`; `merge:windows-latest-yml` (K25); `REQUIRE_UPDATER_YML=1 verify:windows-release`. `GOOGLE_OAUTH_CLIENT_ID` goes to both builds and to the check, which fails when a bundle lacks it.
- **`publish`**: see below. The release is a pre-release and never latest.
- Do not commit the temporary beta `package.json` version bump; the git tag always points at the untouched develop commit.
- Do not use tags with a prerelease suffix for official releases; beta tags are owned by this workflow (`release.yml` ignores `v*-*`).

## Official Release (`main` / `v*`)

- The concurrency group `official-release` runs one release at a time and never cancels one, so the tag push and the main push of a version cannot build twice.
- **`prepare`** (`ubuntu-latest`): `scripts/release-decision.mjs` decides from the version, the remote tag and the release state. A published version is skipped with a green run and a line in the summary; a tag alone or a draft continues. A failed lookup fails the job. The tag `v${package.json.version}` is created only when missing. Packaging runs in the **same** workflow (GITHUB_TOKEN tag pushes do not start new runs).
- **`release-mac`** / **`release-win`**: same build and check order as the beta jobs, from the tagged commit.
- **`publish`**: see below. The release becomes latest.

## Publishing (both workflows)

- Platform jobs build, verify, write their checksum fragment, and hand files over with `upload-artifact`. They have no write permission and never touch the release.
- `publish` (`ubuntu-latest`, needs all other jobs) downloads both artifacts, stops when the tag already has a public release, uploads everything to a **draft**, compares it with `scripts/verify-release-assets.mjs`, and runs `gh release edit --draft=false` as its last step. It gets no signing secrets.
- Installed apps only see public releases, so they stay on the previous version until that last step. A re-run of failed jobs reuses the draft.
- A new release file needs three places: the hand-over list, the `files` list of `publish`, and the expected names in `scripts/`. `tests/scripts/windows-release-workflow-policy.test.ts` compares the lists; `tests/scripts/release-workflow-steps.test.ts` runs the `prepare` and `publish` scripts with stubbed `git` and `gh`.

## Measurement lab

- Scheduled evidence collection for the stability/measurement plan (`docs/plans/gogmeet-performance-stability-hardening.md`, `docs/performance/measurement-lab.md`). Does **not** ship product optimizations or gate PRs.
- **Synthetic** matrix (macOS + Windows): script unit tests + harnesses without package (`blocked` OK), then every benchmark file started once with `GOGMEET_BENCH_SMOKE=1`. No timing gate.
- **Native** jobs (separate, non-PR): host-matching `package:*:dir`, then `scripts/performance/run-native-lab.mjs`: startup/tray/alert, on Windows x64 also safeStorage and an arm64 storage check that has to be blocked. No packaged binary fails the job. Upload with `if: always()`.
- A failed probe does not stop the next one; the runner checks all receipts and fails the job at the end with a list. Keep this workflow out of PR gates.
- Receipts always `productChange: "none"`; synthetic never claims `nativeExecuted: true`.
- Uses the same Bun install + LF-on-Windows patterns as other workflows where applicable.

## Anti-Patterns

- Do not remove `fetch-depth: 0`; the PR check needs base comparisons and the release/beta jobs need tag visibility.
- Do not mark beta pre-releases as latest or omit `prerelease: true`.
- Do not upload to a release from a platform job, or without `draft: true`: the upload action publishes the draft otherwise.
- Do not commit the temporary beta `package.json` version bump from CI.
- Do not add custom Apple password variables or a warning-only artifact check on **official** release. `build/notarize.cjs` and the verifier own official-release proof.
- Do not hand-edit generated icons to satisfy workflow drift; regenerate through `scripts/generate-calendar-tray-icons.mjs`.
- Do not duplicate build/package rules here; source of truth remains package scripts plus `electron-builder.yml`.
- Do not turn `measurement.yml` into a PR-blocking quality gate.
