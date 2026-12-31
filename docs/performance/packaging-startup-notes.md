# Packaging & startup product notes (deferred)

**Status:** Documentation only — no product packaging changes in this track  
**Plan:** Track C5 in `docs/plans/gogmeet-out-of-scope-follow-on.md`  
**Updated:** 2026-07-30

## Scope of this note

Wave C5 is **not** shipping electron-builder, locale, or startup reorder product changes without terminal measurement receipts (`retained`). This file records the conservative candidates and hard constraints so future work does not re-litigate safety.

## Candidates (evidence-gated)

| Candidate | Measurement gate | Must preserve |
| --- | --- | --- |
| Async safeStorage / token IO | None: superseded by [the async safeStorage plan](../plans/async-safe-storage.md), because Electron 46 removes the sync API | Ciphertext integrity; no packaged plaintext fallback |
| electron-builder compression / locale prune | B6 baselines + A/B | `merge:windows-latest-yml`; dual-arch Windows artifacts |
| Startup reorder (tray before the permission check) | None: superseded by [the startup order plan](../plans/startup-order.md), because the check can wait for the user without end | No auto-OAuth on Windows; one macOS prompt |
| Startup reorder (defer updater) | B4 phase evidence | No auto-OAuth on Windows; tray usable within UX budget |
| Bundled Swift helper (related C2) | None: superseded by [the prebuilt helper plan](../plans/prebuilt-swift-helper.md), because a Mac without developer tools cannot compile one | Integrity recompile path; TCC/EventKit flows |

## Non-goals (permanent)

- Disable `safeStorage` or ship packaged plaintext token fallback
- Dual-arch single NSIS for official Windows releases
- Overwriting `latest.yml` without the merge script
- Auto-OAuth on Windows lifecycle
- Claiming packaging “wins” without B-wave receipts

## Bundled Swift helper

Shipped under [its own superseding plan](../plans/prebuilt-swift-helper.md). Each macOS app holds one helper for its own architecture, and the hash of the sources it was built from, in `Contents/Resources`. The app copies it into the secure cache when the cached helper is missing or stale and that hash equals the hash of the current sources. In every other case, and after an integrity failure, it compiles on the device. An unsigned build ships an unsigned helper.

## When to open a product PR

1. Attach B-wave receipt with terminal disposition `retained` (or an explicit product superseding plan).  
2. One candidate per PR stack.  
3. Re-run `bun run guardrails` + package verify scripts for the touched platform.

## Measured packaging changes

### Prebuilt calendar helper: added (2026-12-31)

| App (Electron 45.8.3, Swift 6.4.4, unsigned) | Helper | Hash file | App before | App after | Difference |
| --- | --- | --- | --- | --- | --- |
| arm64 | 86,008 B | 64 B | 256,820 KB | 256,908 KB | 88 KB |
| x64 | 56,496 B | 64 B | 261,736 KB | 261,796 KB | 60 KB |

With an ad hoc signature, the hardened runtime and the Calendar entitlement, the helpers have 86,208 B and 57,760 B. The size with a Developer ID signature was not measured. The shorter first start was not measured, and it was not the reason for the change. Commands, on an arm64 Mac after `bun run build`; for "before", `build/after-pack.cjs` ran without its helper step:

```bash
out="$(mktemp -d)"
CSC_IDENTITY_AUTO_DISCOVERY=false bunx electron-builder --mac --dir --arm64 --x64 --publish never "-c.directories.output=$out"
stat -f '%z %N' "$out"/mac*/GogMeet.app/Contents/Resources/googlemeet-events-*
du -sk "$out"/mac*/GogMeet.app
```

### Helper app stripping: removed (2026-12-31)

`build/after-pack.cjs` tried to strip "Electron Helper" and its variants, but electron-builder has renamed them after the product by then, so no helper was ever stripped. Stripping them under their real names saves nothing, because Electron ships them without debug symbols. The step was deleted.

| App (Electron 45.8.2) | Helper binary before | after `strip -x -S` | On disk | App bundle |
| --- | --- | --- | --- | --- |
| arm64, main helper | 220,096 B | 220,112 B | 216 KB | 257,904 KB |
| arm64, GPU / Plugin / Renderer | 220,112 B | 220,112 B | 216 KB each | 257,904 KB |
| x64, all four | 193,680 B | 193,712 B | 192 KB each | 261,952 KB |

The bundle size is the same with and without the step. Commands, on an arm64 Mac:

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false bunx electron-builder --mac --dir --arm64 --publish never
CSC_IDENTITY_AUTO_DISCOVERY=false bunx electron-builder --mac --dir --x64 --publish never
for app in dist/mac-arm64/GogMeet.app dist/mac/GogMeet.app; do
  du -sk "$app"
  for helper in "$app"/Contents/Frameworks/*.app; do
    name="$(basename "$helper" .app)"
    cp "$helper/Contents/MacOS/$name" /tmp/helper
    stat -f %z /tmp/helper; strip -x -S /tmp/helper; stat -f %z /tmp/helper
  done
done
```
