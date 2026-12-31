# GogMeet Tests — Knowledge Base

Vitest workspace (`vitest.workspace.ts`): seven projects. `tests/bench/` and `vitest.bench.config.ts` are outside the workspace and the coverage gate.

## Projects

| Project | Env | Setup | Scope |
|---------|-----|-------|-------|
| `domain` | Node | `setup.as.ts` | `src/domain/**` |
| `application` | Node | `setup.as.ts` | ports and use cases |
| `main` | Node | `setup.main.ts` | Electron main, scheduler, providers, Swift, IPC, tray |
| `renderer` | jsdom | `setup.as.ts` | browser UI |
| `vertical` | jsdom | `setup.as.ts` | `tests/vertical/**` |
| `shared` | Node | `setup.as.ts` | IPC, cast, aurora |
| `scripts` | Node | `setup.as.ts` | `scripts/` |

## Coverage floors

`bun run test:coverage` fails when any row is below its floor. The floors count the files under a path, whichever project runs them. They sit in the root `thresholds` of `vitest.workspace.ts`, because Vitest ignores coverage options inside a project.

| Files | Lines | Statements | Functions | Branches |
|-------|-------|------------|-----------|----------|
| all of `src/**/*.{ts,tsx}` | 90 | 90 | 90 | 80 |
| `src/main/**` | 90 | 90 | 90 | 80 |
| `src/main/application/**` | 80 | 80 | 80 | 70 |
| `src/domain/**` | 97 | 97 | 96 | 96 |
| `src/shared/**` | 90 | 90 | 80 | 80 |
| `src/renderer/**` | 97 | 95 | 97 | 90 |

Excluded from every row: `swift/calendar-watch-sidecar.ts` and `calendar/providers/darwin-eventkit.ts`. `src/preload` counts only in the first row. When an area falls below its floor, add a test for the behaviour that lost it; do not lower the floor.

Child notes: `tests/{main,renderer,shared,helpers,domain,application}/AGENTS.md`. Script suites are listed in `scripts/AGENTS.md`.

## Structure

```text
tests/
├── setup.main.ts    # Electron mock; imports setup.as.ts
├── setup.as.ts      # Object.prototype.As
├── helpers/         # shared factories and script runners; see helpers/AGENTS.md
├── domain/ application/ shared/ scripts/
├── main/            # flat *.test.ts plus swift/ (six suites, three of them run swiftc)
├── renderer/
├── vertical/        # calendar-publication.test.ts
└── bench/           # *.bench.ts plus bench-run.ts and calendar-parser-fixtures.ts
```

## Patterns

- Names are `[module].test.ts`. No `*.spec.ts`. Imports and `vi.mock` paths use `.js`.
- Casts go through `.As<T>()` / `As<T>(v)` after `setup.as.ts`.
- Branded fixtures: `asTestEventId`, `asTestMeetUrl`, `asTestIsoUtc`. Live-complete fixtures: `okCalendarResult`.
- Graphs: `testAppGraph(overrides)` → `createTestAppGraph` → `createAppGraph`.
- Provider `getEvents` tests pass an `AbortSignal`.
- Timer suites use `vi.useFakeTimers()` and `vi.advanceTimersByTimeAsync()`. Re-read Map/Set refs after a scheduler reset.
- Domain and application suites do not import `electron`. Renderer suites do not import `src/main`.

## Commands

```bash
bun run test
bun run test:coverage
bun run bench:calendar-parser
bun run guardrails:tests
```

## Gaps

- `vertical` is one jsdom loopback (handlers, a preload-shaped `window.api`, and the popover). It is not a packaged three-process smoke.
- CI does not call real EventKit, Swift, or Google.
- Native probe runs live in `measurement.yml`, not in PR gates. Auto-updater download and relaunch are mocked.
