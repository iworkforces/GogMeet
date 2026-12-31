#!/usr/bin/env node
/**
 * Compute the next beta git tag for GogMeet.
 *
 * Usage:
 *   node scripts/next-beta-tag.mjs [--base 1.16.0] [--tags $'v1.16.0-beta-1\nv1.16.0-beta.2']
 *
 * Prints JSON: { base, betaNumber, tag, appVersion }
 *
 * The tag is "v" plus the app version. electron-updater reads the channel from
 * the tag, and it takes the older vX.Y.Z-beta-N form for a channel "beta-N" that
 * no install follows. Old tags still count towards the next number.
 */
import { readFileSync } from "node:fs";
import { isMainScript } from "./entrypoint.mjs";

function parseArgs(argv) {
  let base = null;
  let tagsRaw = "";
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") {
      base = argv[++i];
    } else if (a === "--tags") {
      tagsRaw = argv[++i] ?? "";
    }
  }
  return { base, tagsRaw };
}

function baseFromPackageJson() {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return String(pkg.version).split("-")[0];
}

export function computeNextBeta(base, tagList) {
  if (!/^\d+\.\d+\.\d+$/.test(base)) {
    throw new Error(`base must be X.Y.Z, got: ${base}`);
  }
  const betaTag = new RegExp(`^v${base.replaceAll(".", "\\.")}-beta[-.](\\d+)$`);
  let max = 0;
  for (const line of String(tagList).split(/\r?\n/)) {
    const tag = line.trim().replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
    const match = betaTag.exec(tag);
    if (match) max = Math.max(max, Number(match[1]));
  }
  const betaNumber = max + 1;
  const appVersion = `${base}-beta.${betaNumber}`;
  return { base, betaNumber, tag: `v${appVersion}`, appVersion };
}

if (isMainScript(import.meta.url)) {
  const { base: baseArg, tagsRaw } = parseArgs(process.argv);
  const base = baseArg ?? baseFromPackageJson();
  const result = computeNextBeta(base, tagsRaw);
  process.stdout.write(JSON.stringify(result) + "\n");
}
