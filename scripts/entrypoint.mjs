import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * True when Node was started with this module as its script.
 *
 * Node resolves symlinks in `import.meta.url` but not in `process.argv[1]`, so
 * both sides are compared as real paths. Comparing them directly made a verifier
 * started through a linked checkout do nothing and exit 0.
 *
 * @param {string} moduleUrl the caller's `import.meta.url`
 * @param {string | undefined} [scriptPath]
 * @returns {boolean}
 */
export function isMainScript(moduleUrl, scriptPath = process.argv[1]) {
  try {
    return realpathSync(scriptPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // A missing or unresolvable entry path cannot be this module.
    return false;
  }
}