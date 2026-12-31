# Build Hooks and Packaging Assets

Electron Builder resources and packaging hooks. Operational packaging code, not app runtime. Root `package.json` is the version source of truth; `electron-builder.yml` consumes it through `${version}` in artifact names. Package scripts live in `package.json` (mac DMG+ZIP; win NSIS+portable x64/arm64).

## Files

| File                             | Role                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `after-pack.cjs`                 | **darwin only**: builds the calendar helper for the app's architecture (`../scripts/swift-helper-package.mjs`), strips framework + main binary, prunes locales, sets `minimumSystemVersion` for `latest-mac.yml` |
| `sign.cjs`                       | `mac.sign` hook: electron-builder's own signing, with other entitlements for the calendar helper. Not called without a signing identity |
| `entitlements.mac.plist`         | Main app entitlements (mac signing)                                                                                         |
| `entitlements.mac.inherit.plist` | Inherited helper/framework entitlements                                                                                     |
| `entitlements.calendar-helper.plist` | Calendar only, for `Resources/googlemeet-events-<arch>`                                                                 |
| `icon.icns`                      | macOS app icon (`scripts/generate-calendar-tray-icons.mjs` + iconutil)                                                      |
| `icon.ico`                       | Windows app icon multi-size (same script via sharp, any OS)                                                                 |
| `notarize.cjs`                   | Darwin `afterSign` hook: `notarytool` with deadlines and retries, then staple + validate, when Apple credentials are present |

## Where to Look

| Task                        | Location                                      | Notes                                              |
| --------------------------- | --------------------------------------------- | -------------------------------------------------- |
| Packaged file set / targets | `../electron-builder.yml`                     | mac DMG/ZIP; win NSIS+portable; `asarUnpack` **both** Swift sources |
| Shrink mac bundle           | `after-pack.cjs`                              | Gate: `electronPlatformName === "darwin"`          |
| App / tray icons            | `../scripts/generate-calendar-tray-icons.mjs` | icns, ico, mac 18/36 tray, win 16/32 tray          |

## Packaging rules

- `afterPack` / `mac.sign` / `afterSign` wired from root `electron-builder.yml`.
- The calendar helper is built in `afterPack`, so it is signed with the app and never after it. A failed compile fails the build. With a custom `mac.sign`, electron-builder no longer prints its "skipped macOS application code signing" line for an unsigned build.
- Keep release versions in root `package.json`. Electron Builder interpolates that value through `${version}`; do not maintain a second version in build assets.
- Mac: DMG+ZIP for arm64 + x64; `minimumSystemVersion` **13.0**, because Electron 45 does not start on older systems; built-in `notarize: false`. The custom `afterSign` hook runs only for Darwin, submits the signed `.app` with `notarytool`, then staples and validates it before container creation when `APPLE_ID`, `APPLE_TEAM_ID`, and an app-specific password are available. It also accepts the legacy password variable with a warning, and skips notarization when credentials are absent.
- `latest-mac.yml` carries the same minimum as Darwin's version, **22.0.0**, because electron-updater compares it with `os.release()`. electron-builder does not write that field; `after-pack.cjs` adds it through `releaseInfo`. When Electron raises its minimum, change `electron-builder.yml`, `after-pack.cjs`, `scripts/macos-release-verifier-helpers.mjs`, and `README.md` together.
- `notarize.cjs` runs once per architecture. Its `LIMITS` must fit twice into the 60-minute macOS job; `tests/main/notarize.test.ts` checks that. After a timeout it resumes the submission Apple already has instead of uploading again.
- `files` packs `src/assets/`, not the top-level `assets/` folder, which only holds README images.
- Official Windows artifacts: separate `--x64` and `--arm64` invocations (not dual-arch single NSIS).
- Both Swift sources must stay in `files` and `asarUnpack` for mac packaged builds: `src/main/googlemeet-events.swift` and `src/main/swift/event-occurrence-identity.swift` (the source of the packaged helper, the fallback on the device, and the dual-source hash).
- Do not hand-edit generated `icon.icns` / `icon.ico` / tray PNGs.
- The two `entitlements.mac*` plists grant `allow-jit`; only the app's one adds Calendar and Apple Events. `assertEntitlements` requires `allow-jit` and rejects `allow-unsigned-executable-memory` and `disable-library-validation`, and a test applies it to both plists. Do not add either one.

## Anti-patterns

- Assuming `.app` layout on non-darwin after-pack paths.
- Removing `en.lproj` when pruning locales.
- Claiming Windows Authenticode is always required (unsigned dogfood allowed when `WIN_CSC_*` absent).
