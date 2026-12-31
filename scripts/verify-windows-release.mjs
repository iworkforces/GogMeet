#!/usr/bin/env node
/**
 * Windows release artifact verifier (Wave 6 MVP inventory checks).
 *
 * Expects electron-builder outputs under dist/ for the current package.json
 * version. Official release (Wave 7) can set REQUIRE_UPDATER_YML=1 and
 * REQUIRE_WIN_SIGN=1 for stricter gates. With GOOGLE_OAUTH_CLIENT_ID set, both
 * bundles must contain that client ID.
 *
 * Usage:
 *   node scripts/verify-windows-release.mjs
 *   bun run verify:windows-release
 *
 * Exit 0 on success; non-zero with a clear message on failure.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainScript } from "./entrypoint.mjs";
import { verifyWindowsLatestYml } from "./windows-latest-yml-verifier.mjs";
import { verifyWindowsAuthenticode } from "./windows-authenticode-verifier.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");

function readVersion() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error("package.json version is missing");
  }
  return pkg.version;
}

/**
 * @param {string} version
 * @returns {string[]}
 */
export function expectedWindowsArtifacts(version) {
  const base = `GogMeet-${version}`;
  return [
    `${base}-x64.exe`,
    `${base}-arm64.exe`,
    `${base}-x64-portable.exe`,
    `${base}-arm64-portable.exe`,
  ];
}

/**
 * Only the NSIS installers update themselves, so only they need a blockmap.
 * @param {string} version
 * @returns {string[]}
 */
export function expectedWindowsBlockmaps(version) {
  return [`GogMeet-${version}-x64.exe.blockmap`, `GogMeet-${version}-arm64.exe.blockmap`];
}

/** Bundles that the x64 and arm64 installers were packed from. */
const UNPACKED_BUNDLES = ["win-unpacked", "win-arm64-unpacked"].map((folder) =>
  join(folder, "resources", "app.asar"),
);

/**
 * An app without the client ID can't connect to Google, and nothing else in the
 * build notices. Messages never contain the ID.
 * @param {string} dir
 * @param {string} clientId
 * @returns {string | null}
 */
function findBakedClientIdProblem(dir, clientId) {
  for (const bundle of UNPACKED_BUNDLES) {
    const path = join(dir, bundle);
    if (!existsSync(path)) return `Cannot check the Google client ID, missing: ${bundle}`;
    if (!readFileSync(path).includes(clientId)) return `Google client ID is not baked into ${bundle}`;
  }
  return null;
}

/**
 * @param {{ distDir?: string, requireUpdaterYml?: boolean, requireWinSign?: boolean, googleOAuthClientId?: string, files?: string[], verifySignature?: typeof verifyWindowsAuthenticode }} opts
 */
export function verifyWindowsReleaseInventory(opts = {}) {
  const dir = opts.distDir ?? distDir;
  const version = readVersion();
  const expected = expectedWindowsArtifacts(version);
  const onDisk = opts.files ?? (existsSync(dir) ? readdirSync(dir) : []);

  const missing = expected.filter((name) => !onDisk.includes(name));
  if (missing.length > 0) {
    return {
      ok: false,
      version,
      expected,
      missing,
      message: `Missing Windows artifacts for v${version}: ${missing.join(", ")}`,
    };
  }

  for (const name of expected) {
    const full = join(dir, name);
    if (!existsSync(full)) {
      return {
        ok: false,
        version,
        expected,
        missing: [name],
        message: `Missing file on disk: ${full}`,
      };
    }
    const st = statSync(full);
    if (!st.isFile() || st.size < 1024) {
      return {
        ok: false,
        version,
        expected,
        missing: [],
        message: `Artifact too small or not a file: ${name} (${st.size} bytes)`,
      };
    }
  }

  // Without a blockmap electron-updater silently downloads the whole installer.
  for (const name of expectedWindowsBlockmaps(version)) {
    const stats = statSync(join(dir, name), { throwIfNoEntry: false });
    if (stats === undefined || stats.size === 0) {
      return {
        ok: false,
        version,
        expected,
        missing: stats === undefined ? [name] : [],
        message:
          stats === undefined
            ? `Missing Windows blockmap for v${version}: ${name}`
            : `Windows blockmap ${name} is empty`,
      };
    }
  }

  const clientId = opts.googleOAuthClientId?.trim() ?? "";
  const clientIdProblem = clientId === "" ? null : findBakedClientIdProblem(dir, clientId);
  if (clientIdProblem !== null) {
    return { ok: false, version, expected, missing: [], message: clientIdProblem };
  }

  const requireYml = opts.requireUpdaterYml === true || process.env["REQUIRE_UPDATER_YML"] === "1";
  if (requireYml) {
    const ymlPath = join(dir, "latest.yml");
    if (!existsSync(ymlPath)) {
      return {
        ok: false,
        version,
        expected,
        missing: ["latest.yml"],
        message: "REQUIRE_UPDATER_YML=1 but dist/latest.yml is missing",
      };
    }
    const validation = verifyWindowsLatestYml({
      metadata: readFileSync(ymlPath, "utf-8"),
      version,
      distDir: dir,
    });
    if (!validation.ok) {
      return {
        ok: false,
        version,
        expected,
        missing: [],
        message: validation.message,
      };
    }
  }

  if (opts.requireWinSign === true || process.env["REQUIRE_WIN_SIGN"] === "1") {
    for (const name of expected) {
      const full = join(dir, name);
      let signature;
      try {
        if (lstatSync(full).isSymbolicLink()) {
          return {
            ok: false,
            version,
            expected,
            missing: [],
            message: `Windows artifact is a symlink: ${name}`,
          };
        }
        signature = (opts.verifySignature ?? verifyWindowsAuthenticode)(full);
      } catch (error) {
        return {
          ok: false,
          version,
          expected,
          missing: [],
          message: `Windows signature check failed for ${name}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!signature.ok) {
        return {
          ok: false,
          version,
          expected,
          missing: [],
          message: `Invalid Windows signature for ${name}: ${signature.message}`,
        };
      }
    }
  }

  return {
    ok: true,
    version,
    expected,
    missing: [],
    message: `OK: ${expected.length} Windows artifacts present for v${version}`,
  };
}

function main() {
  try {
    const result = verifyWindowsReleaseInventory({
      googleOAuthClientId: process.env["GOOGLE_OAUTH_CLIENT_ID"],
    });
    if (!result.ok) {
      console.error(`[verify-windows-release] ${result.message}`);
      process.exit(1);
    }
    console.log(`[verify-windows-release] ${result.message}`);
  } catch (err) {
    console.error("[verify-windows-release]", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

if (isMainScript(import.meta.url)) {
  main();
}
