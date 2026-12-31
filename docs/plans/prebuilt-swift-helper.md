# Prebuilt Swift calendar helper

**Status:** Accepted, 2026-12-31. This is the explicit superseding plan that `docs/performance/packaging-startup-notes.md` asks for. It replaces the condition "B4 helper-phase dominance" for this one change.

## Why no startup receipt decides this

A receipt measures how long the first compile takes. The reason for this change is a different one: a Mac without the Xcode Command Line Tools has no `swiftc`, so GogMeet has no calendar there at all. No timing can show that, because the measuring Mac has the tools. The shorter first start is a side effect, and this plan claims no number for it.

## Decision

Each macOS app ships one compiled calendar helper for its own architecture. Compiling on the device stays as the fallback.

| Part | Decision |
| --- | --- |
| Where it is built | `build/after-pack.cjs`, once per architecture, before electron-builder signs. A failed compile fails the build |
| From what | The two Swift files that are already in `app.asar.unpacked` of the same app, joined as `readSwiftSource` joins them, with the compiler flags of `binary-compiler.ts` |
| Where it lands | `Contents/Resources/googlemeet-events-<arch>`, the first path of `resolveBundledHelperPath`, and `googlemeet-events-<arch>.source.hash` beside it |
| When the app uses it | The cached helper is missing or stale, and the bundled hash equals the hash of the current sources. Otherwise the app compiles |
| After an integrity failure | One rebuild on the device. The bundled copy stays out until the user retries or the Mac wakes, so a copy that macOS refused does not come back |
| Signature | electron-builder signs the helper together with the app. `build/sign.cjs` gives it its own entitlements: Calendar and nothing else |
| Release check | Every build: the helper exists, has the right architecture, and matches the sources. Signed builds: also the same Developer ID as the app, the hardened runtime, and the entitlement |

## What must not change

- The private cache folder and its modes: the app never runs the helper from its Resources folder.
- The rules for a rebuild: timeout, overflow, exits 2, 3 and 4, and other failures never cause one.
- The frozen limits in `docs/security/permanent-guardrails.md`.
- The Swift sources. Any change there makes every installed helper stale.
- Windows packages.
- The entitlements of the app and of the Electron helpers.
- An unsigned build is called unsigned in docs and release text.

## Before a release

macOS may attribute the calendar permission of a prebuilt helper differently from one that was compiled on the device. Nobody can check that on a Mac that already has the tools and a grant, so these steps stay manual. Run them on a clean user account or virtual machine without the Command Line Tools, once for arm64 and once for x64:

1. Install the signed and notarized build and start it.
2. macOS asks for calendar access for GogMeet, not for `googlemeet-events`. Allow it.
3. The tray lists the events of today and tomorrow, and no dialog offers to install developer tools.
4. Restart the app and log in again: macOS does not ask a second time.

## Way back

Remove the helper step from `build/after-pack.cjs` and the helper check from the release verifier. The app then finds no bundled copy and compiles on the device, as before.
