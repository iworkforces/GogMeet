# Measurement lab (read-only evidence)

How to run the measurement harnesses that gate future optimization work.  
**No product optimizations** ship from these scripts. Receipts use `status`: `retained|rejected|blocked` and must carry `productChange: "none"`.

Active plan: `docs/plans/gogmeet-performance-stability-hardening.md`.

## Safety

| Rule | Detail |
| --- | --- |
| Credentials | Optional `GOGMEET_GOOGLE_BENCH_TOKEN` — short-lived access token only. **Never** commit or log it. |
| Probe userData | Packaged probes write **only** under disposable dirs: `os.tmpdir()/gogmeet-perf-probe-*` via Electron `--user-data-dir`. Parent scripts delete the root in `finally`. |
| Product userData | Harnesses must not write the default app userData token/cache stores. |
| Traces | `GOGMEET_PERF_TRACE=1` only for probes; fixed file `gogmeet-perf-trace-v1.jsonl`; caps 1024 rows / 1 MiB; no secret/user-content fields. |
| Paths | No caller/env-controlled product trace path — fixed basename under isolated userData only. Evidence copies go to script-level `--output-dir`. |
| Architecture | Native success requires host platform/arch matching artifact arch. Cross-built arm64 on x64 is `blocked/native-runner-unavailable`. |
| Retained | A `retained` receipt authorizes **only** a separate user-approved optimization plan. It never flips product code in this lab. |

## Status semantics

| Status | Exit | Meaning |
| --- | ---: | --- |
| `blocked` | 0 | Nothing was measured because a prerequisite is missing (no package, wrong OS/arch, no secret, too few usable Google answers). |
| `retained` | 0 | Thresholds met; still `productChange: "none"`. Follow-up plan required for any optimization. |
| `rejected` by a threshold | 0 | A complete measurement that missed a limit or varied too much. |
| `rejected` after a failed probe | 1 | The app was launched and left no usable measurement: crash, timeout, refused start, missing or malformed trace, no closing row, or fewer rows than required. |

The four packaged harnesses share this rule through `exitCodeForOutcome` in `scripts/performance/helpers/stats.mjs`. Anything it cannot classify exits 1. `receipt.json` is written before the exit and names the reason.

`perf:google` exits 1 only when two complete answers differ (`paired-shadow-mismatch`). `perf:build-package` exits 1 when a build or package command fails.

## What the numbers mean

- **Startup total** is the time from the start of the first executed phase to the end of the last one in the same launch. It is not the sum of the phases, because they overlap and leave gaps. p50, p95 and variation are taken over ten launches.
- **Google** compares the app's `fields` selectors with whole resources. Each poll sends the requests of the app's first sync: the calendar list and two local days of every selected calendar. After three polls to warm up come ten pairs, one poll without and one with the selectors, which take turns at going first. A pair counts only if both polls read every page. Below eight valid pairs the receipt is `blocked` and has no size or latency; `failedAttempts` counts the errors by kind. An authentication error ends the run at once.

  | Field in `live` | Meaning |
  | --- | --- |
  | `withoutFields`, `withFields` | One side each: `medianDecodedBytes`, `p50LatencyMs`, `p95LatencyMs` and `coefficientOfVariation` of a poll |
  | `medianBytesImprovePct` | How much smaller the median poll is with the selectors, in percent of the one without |
  | `mismatch` | Set when the two sides of a pair disagree on the number of calendars, pages or events |
  | `last` | Counts of the last valid poll with the selectors |

  Bytes are response bodies **after decompression**, the same bytes the app's 8 MiB limit counts. They are not bytes on the wire: Google compresses the answers, so the saving in mobile data differs and is not measured here.

  The receipt is `retained` when it meets every limit in `retainedCriteria`. Otherwise its reason is `variance-invalid`, `bytes-improvement` or `p95-latency-regression`, checked in this order. Latency over a network often varies too much; the byte figures are valid all the same.
- **Alert** compares two ways to show an alert. In `hideReuse` one window serves all alerts and stays hidden between them, as in the app. In `destroyBetween` every alert opens a new window. A sample starts at `showAlert` and ends when the window reports that it is visible. The probe then dismisses the alert the way a click does and waits until the window is hidden before it asks for the next one.

  Each sequence has 20 samples, stated as `sampleCount`. Its first alert is left out, because it has to open a window in both sequences. The receipt is `retained` when the kept window is faster by at least 20 percent and 25 ms at p50 and its variation stays below 0.1. Otherwise the reason is `p50-improvement` or `cv`.

  On macOS a window counts as visible only when it really is on screen, so the display has to be on and unlocked. If a window does not appear or go within 10 seconds, the probe ends with an error and the receipt says `crash`. A trace without one of the sequences fails with `missing-alert-sequence`, one with fewer than 20 samples with `insufficient-alert-samples:` and the name of the sequence.
- **Tray** counts what becomes of the calendar signals that ask for a new menu, for 20, 200 and 1,000 meetings. The four counts are stated in total and for each size under `sizes`, and `signalsSent` is always the sum of the other three.

  | Field | Meaning |
  | --- | --- |
  | `signalsSent` | Signals the probe sent |
  | `merged` | Signals that arrived in the same turn as another one and were answered together with it |
  | `skipped` | Rebuilds the tray left out because the menu would have been the same |
  | `installed` | Menus that were built and set |
  | `duplicatePairRate` | `skipped` as a share of `skipped` and `installed` |

  The sequence is fixed. For each size come ten refreshes whose two signals follow each other, as after a poll, and ten whose signals arrive at once. Every other refresh brings the same meetings again. The tray should therefore merge 10 of 40 signals, skip 20 and build 10. Other numbers mean that merging or the comparison of menus works differently. The rate describes this sequence and not how often the menu is rebuilt on a working day.

  Thirty forced rebuilds for each size give `p50`, `p95` and variation (`cv`). They cannot be skipped and do not count for the rate. The limits apply to each size by itself: a rate of 0.5 or more, p95 of 1 ms or more, and variation below 0.1. If a size meets them, the receipt is `retained` and its reason names it, for example `thresholds-met:1000`. Otherwise the reason is `no-size-meets-thresholds`, and every size says which limit it missed: `duplicate-pair-rate`, `p95-saving` or `cv`.

  Without signals there is no rate, so a trace with forced rebuilds only, or one from an older version, fails with `no-tray-signals`.
- **Secure storage** times four store calls of the packaged Windows app, ten times each. The receipt lists them under `operations`, each with `sampleCount`, `p50`, `p95`, variation (`cv`), and its own `status` and `reason`.

  | Operation | What one sample covers |
  | --- | --- |
  | `auth-save` | Encrypt the Google sign-in, write and flush a temporary file, rename it to `calendar-auth/google.enc` |
  | `auth-load` | Read, decrypt and check that file |
  | `cache-save`, `cache-load` | The same for `calendar-cache.enc` with one synthetic meeting |

  The limits apply to each operation by itself: p95 of 10 ms or more, at least five samples of 10 ms or more, and variation below 0.1. If one operation meets them, the receipt is `retained` and its reason names it, for example `thresholds-met:auth-save`. Otherwise the reason is `no-operation-meets-threshold`, and every operation says which limit it missed: `p95-below-10ms`, `slow-cycle-count` or `cv`.

  The numbers include the disk, and for a save on Windows also the wait for a scanner that holds the file. A slow save next to a quick load of the same file therefore points to writing, not to encryption. With ten samples p95 is the slowest one, so read it together with `p50`; the first `auth-save` may include the time Electron needs to fetch its key.

  A trace that lacks an operation fails with `missing-storage-operation:` and its name. One with a single row for all four calls, as older versions wrote it, fails with `combined-storage-trace`. The search for plaintext and the check of a damaged file run after the last sample.
- **Build and package** results belong to the system and processor that ran them. The other entries of the receipt stay `blocked` without samples.

## Commands

```bash
# Synthetic / blocked-without-prereq (always safe)
bun run perf:google
bun run perf:tray
bun run perf:safe-storage
bun run perf:startup
bun run perf:alert
bun run perf:build-package

# Packaged native (host-matching directory package required)
bun run package:mac:dir   # or package:win:dir on Windows
export GOGMEET_APP_PATH="/path/to/GogMeet.app/Contents/MacOS/GogMeet"  # or .exe
bun run perf:startup -- --output-dir .omo/evidence/local/startup
bun run perf:tray -- --output-dir .omo/evidence/local/tray
bun run perf:alert -- --output-dir .omo/evidence/local/alert
# Windows x64 only for meaningful safeStorage native timing:
bun run perf:safe-storage -- --output-dir .omo/evidence/local/safe-storage

# Optional live Google (local/CI secret)
export GOGMEET_GOOGLE_BENCH_TOKEN='ya29.…'   # never echo
bun run perf:google

# Real build and package timings. Replaces lib/ and leaves the last build there.
GOGMEET_PERF_RUN_BUILD=1 bun run perf:build-package -- --output-dir .omo/evidence/local/build-package

# Summarize one or more traces by phase, menu size or alert sequence
cat .omo/evidence/local/startup/sample-*/gogmeet-perf-trace-v1.jsonl \
  | bun run perf:report -- --stdin --table
```

Without `GOGMEET_PERF_RUN_BUILD=1`, `perf:build-package` starts nothing and reports `blocked`. With it, a full run takes as long as five clean `bun run build` runs plus one `package:mac:dir` or `package:win:dir`, which builds once more before it packages. On an Apple M5 with Electron already downloaded that took 6 seconds: about 0.4 seconds for each build and 4 seconds for the package (macOS arm64, 2026-12-31). The first package on a machine also downloads Electron. The package goes to a temporary folder in `dist/` that the script removes again.

`perf:report` counts failed operations apart from the latency and lists the rows it left out, such as phases that the probe profile does not exercise. Without `--table` it prints JSON. It ends with exit code 1 on an unknown or malformed row.

Receipts write under `.omo/evidence/` (gitignored). Never commit `.omo/evidence/`.

## CI

Workflow `.github/workflows/measurement.yml` (manual / weekly):

- **Synthetic** job on macOS + Windows: script unit tests, harnesses without package (`blocked` OK), and every benchmark in `tests/bench/` started once without a timing limit
- **Native macOS** job: `package:mac:dir`, then startup/tray/alert
- **Native Windows x64** job: `package:win:dir`, then startup/tray/alert/safeStorage, plus a storage check for an arm64 artifact that has to be `blocked`
- Both native jobs use `scripts/performance/run-native-lab.mjs`. It runs every probe even after a failure, checks each receipt, lists the failures in the job summary and exits 1 if there was one. An unexpected `blocked` is a failure.
- A package step that leaves no app binary fails the job
- Uploads receipts with `if: always()`
- Does **not** gate PRs; release/beta workflows unchanged

## Product follow-ups

Optimization product PRs require:

1. A terminal receipt of `retained` with `productChange: "none"`
2. A **separate** user-approved implementation plan
3. Permanent guardrails still green: `bun run guardrails`
