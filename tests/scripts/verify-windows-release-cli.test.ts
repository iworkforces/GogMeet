import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  expectedWindowsArtifacts,
  expectedWindowsBlockmaps,
} from "../../scripts/verify-windows-release.mjs";

const optionalChecks = ["REQUIRE_WIN_SIGN", "REQUIRE_UPDATER_YML", "GOOGLE_OAUTH_CLIENT_ID"];

describe("Windows release CLI environment", () => {
  it.each([
    ["no optional check", {}, null],
    ["native signing", { REQUIRE_WIN_SIGN: "1" }, expectedWindowsArtifacts("9.8.7")[0]],
    ["the baked client ID", { GOOGLE_OAUTH_CLIENT_ID: "marker-id" }, "win-unpacked"],
  ])("runs %s when the environment asks for it", (_name, requested, failure) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gogmeet-win-release-cli-")));
    try {
      const scripts = join(root, "scripts");
      const dist = join(root, "dist");
      mkdirSync(scripts);
      mkdirSync(dist);
      const version = "9.8.7";
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version }));
      for (const name of [
        "entrypoint.mjs",
        "verify-windows-release.mjs",
        "windows-latest-yml-verifier.mjs",
        "windows-authenticode-verifier.mjs",
      ]) {
        copyFileSync(new URL(`../../scripts/${name}`, import.meta.url), join(scripts, name));
      }
      for (const name of expectedWindowsArtifacts(version)) {
        writeFileSync(join(dist, name), Buffer.alloc(2048));
      }
      for (const name of expectedWindowsBlockmaps(version)) {
        writeFileSync(join(dist, name), "blockmap");
      }
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !optionalChecks.includes(name)),
      );

      const child = spawnSync(process.execPath, [join(scripts, "verify-windows-release.mjs")], {
        env: { ...environment, ...requested },
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 16 * 1024,
        shell: false,
      });

      expect(child.error).toBeUndefined();
      expect(child.status).toBe(failure === null ? 0 : 1);
      expect(child.stderr).toContain(failure ?? "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
