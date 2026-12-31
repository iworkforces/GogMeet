#!/usr/bin/env node
/**
 * Fixed-exclusion workspace fingerprint for F1–F4 receipts.
 * Reviewers cannot choose exclusions.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** Generated folders, at the top of the repository only: `src/renderer/lib/` is source. */
const EXCLUDE_PREFIXES = [
  ".omo/evidence/",
  "lib/",
  "dist/",
  "coverage/",
  "node_modules/",
];
const EXCLUDE_EXACT = new Set([".eslintcache"]);
const EXCLUDE_SUFFIXES = [".tsbuildinfo"];

/** Spelled out so that no setting of the developer's own Git changes the bytes we hash. */
const DIFF_ARGS = [
  "-c",
  "core.quotePath=true",
  "diff",
  "--binary",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=3",
  "--inter-hunk-context=0",
  "--diff-algorithm=myers",
  "--indent-heuristic",
  "-O/dev/null",
  "HEAD",
];

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function isExcluded(path) {
  return (
    EXCLUDE_EXACT.has(path) ||
    EXCLUDE_PREFIXES.some((p) => path.startsWith(p)) ||
    EXCLUDE_SUFFIXES.some((s) => path.endsWith(s))
  );
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "buffer", maxBuffer: 50 * 1024 * 1024 });
}

/** Content of a file, or the target of a symlink, which is what Git would store for it. */
function readUntracked(root, path) {
  const abs = join(root, path);
  try {
    return lstatSync(abs).isSymbolicLink() ? readlinkSync(abs) : readFileSync(abs);
  } catch (err) {
    throw new Error(`cannot read untracked file ${path} (${err.code})`, { cause: err });
  }
}

function main() {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"])
    .toString("utf8")
    .replace(/\r?\n$/, "");
  const head = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
  const trackedDiffSha = sha256Hex(git(root, DIFF_ARGS));

  const untracked = git(root, ["ls-files", "-z", "--others", "--exclude-standard"])
    .toString("utf8")
    .split("\0")
    .filter((path) => path.length > 0 && !isExcluded(path))
    .sort();
  // Zero bytes cannot occur in a name, so no file name can imitate another entry.
  const manifest = untracked
    .map((path) => `${path}\0${sha256Hex(readUntracked(root, path))}\0`)
    .join("");

  const out = {
    HEAD: head,
    trackedDiffSha256: trackedDiffSha,
    untrackedManifestSha256: sha256Hex(manifest),
    untrackedCount: untracked.length,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

try {
  main();
} catch (err) {
  console.error(`[perf:workspace-fingerprint] ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
}
