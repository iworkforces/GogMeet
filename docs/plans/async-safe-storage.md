# Move the calendar files to async safeStorage

**Status:** Implemented on `develop`; two release checks are open (see below)
**Supersedes:** the `retained` receipt gate for "Async safeStorage / token IO" in `docs/performance/packaging-startup-notes.md`

## Why now

Electron 45 deprecates `safeStorage.encryptString`, `decryptString` and `isEncryptionAvailable`, and [Electron 46 removes them](https://github.com/electron/electron/blob/main/docs/breaking-changes.md). Without this move the next major upgrade could neither read nor write a user's Google sign-in. That is the reason for the change. It claims no speed-up, so no measurement receipt decides it.

## What changed

- `src/main/calendar/encrypted-file.ts` is the only module that calls `safeStorage`. The token store, the sync-token store and the offline cache read, write and delete through it, in the lane that `serializeByPath` gives each file. `writeSecureFile` is still the only write path.
- A write asks `isCurrent` again after the encryption, before the temporary file exists, and `writeSecureFile` asks once more before the rename.
- `shouldReEncrypt` leads to one write of the same text under the current key. If that write fails, the old file stays and the next read tries again.
- The file format, the paths and the error reasons are the same as before.

## Facts the code relies on

Checked against the Electron 45.8.3 and Chromium 156.0.8078.159 sources and by running Electron 45.8.3:

- Both APIs use the same key and the same `v10` format on macOS. Token, sync-token and cache files written by the stores of the previous release open in the new stores in another process, and the other way round. This ran with `--use-mock-keychain` and a throwaway profile. Electron promises the same for Windows; that is not checked yet.
- `shouldReEncrypt` is true when the key that opened the text is not the one new text gets. `result` is already the final text. The Electron docs advise calling `decryptStringAsync` again, but that returns the same text and the same flag until something writes the file again. So the stores encrypt `result` and replace the file.
- `isAsyncEncryptionAvailable()` answers true once Electron has looked for a key, even when it found none. `encryptStringAsync` then rejects. The stores treat that as "secure storage is unavailable" and write nothing.
- A decryption that fails only because the key is away has "temporarily unavailable" in its message and no other mark. It is reported as `secure-storage-unavailable`, so the app does not ask the user to reconnect.
- Electron looks for the key once per run. If the user denies keychain access, a restart is needed before the files open again.

## Must stay true

- A packaged build never writes plaintext, not even to the temporary file. `GOGMEET_ALLOW_PLAINTEXT_TOKENS=1` counts only in an unpackaged build.
- A file that cannot be decrypted is kept byte for byte.

## Open release checks

Neither can be done with the mock keychain:

1. macOS: install the previous signed release, connect or seed a profile, install the new signed build over it and confirm that the files open without a keychain prompt.
2. Windows: do the same with the NSIS installer on x64, and confirm that Google stays connected.

Close this plan when both have passed.