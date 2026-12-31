/**
 * Packaging layout check for the macOS calendar helper: both Swift sources exist,
 * and electron-builder.yml packs them (`files`) and keeps them outside the asar
 * archive (`asarUnpack`), where swiftc can read them.
 * Run: node scripts/check-swift-package-layout.mjs [config]
 */

import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SWIFT_SOURCES } from "./swift-helper-package.mjs";

const PACKAGING_LISTS = ["files", "asarUnpack"];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = process.argv[2] ?? join(root, "electron-builder.yml");

// js-yaml is a dependency of electron-updater, not of this package.
const updaterRequire = createRequire(createRequire(import.meta.url).resolve("electron-updater"));
const yaml = updaterRequire("js-yaml");

for (const source of SWIFT_SOURCES) {
  const path = join(root, source);
  if (!(await stat(path)).isFile()) throw new Error(`Not a file: ${path}`);
}

const config = yaml.load(await readFile(configPath, "utf8"), { filename: configPath });

const missing = PACKAGING_LISTS.flatMap((list) => {
  const entries = config?.[list];
  return SWIFT_SOURCES.filter((source) => !Array.isArray(entries) || !entries.includes(source)).map(
    (source) => `${configPath}: ${list} does not list ${source}`,
  );
});

if (missing.length > 0) {
  console.error(missing.join("\n"));
  process.exitCode = 1;
} else {
  console.log("ok: files and asarUnpack list both Swift sources");
}
