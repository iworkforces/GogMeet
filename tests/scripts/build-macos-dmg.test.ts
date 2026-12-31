import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The script refuses to run elsewhere, and it relies on BSD tools. */
const describeMac = process.platform === "darwin" ? describe : describe.skip;

/** bash reads this file before the script. No real build, keychain or disk image is used. */
const STUBS = `
log() { printf '%s\\n' "$*" >> "$CALLS"; }
uname() { if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi; }
security() { printf '%s\\n' "$IDENTITIES"; }
bun() {
  log "bun $*\${CSC_NAME:+ CSC_NAME=$CSC_NAME}\${CSC_IDENTITY_AUTO_DISCOVERY:+ DISCOVERY=$CSC_IDENTITY_AUTO_DISCOVERY}"
  case "$*" in *"--mac "*) mkdir -p dist/mac-arm64/GogMeet.app ;; esac
  case "$*" in *"--mac dmg"*) echo dmg > dist/GogMeet-1.0.0-arm64.dmg ;; esac
}
codesign() {
  log "codesign $*"
  if [ "$1" = --verify ]; then
    if [ "$VERIFY" = interrupt ]; then kill -INT $$; fi
    [ "$VERIFY" = ok ]
  fi
}
hdiutil() {
  log "hdiutil $*"
  case "$1" in
    attach) echo "\${@: -1}" > "$MOUNTED"; mkdir "\${@: -1}/GogMeet.app" ;;
    detach) rm -r "$2/GogMeet.app" "$MOUNTED" ;;
  esac
}
mount() { if [ -f "$MOUNTED" ]; then echo "/dev/disk9 on $(cat "$MOUNTED") (hfs, read-only)"; fi; }
`;

describeMac("build-macOS-dmg.sh", () => {
  let directory: string;
  let project: string;

  const build = (
    options: { identities?: string; verify?: string; args?: string[] } = {},
  ): { status: number | null; signal: NodeJS.Signals | null; output: string; calls: string[] } => {
    const result = spawnSync("bash", [join(project, "build-macOS-dmg.sh"), ...(options.args ?? [])], {
      encoding: "utf8",
      env: {
        ...process.env,
        BASH_ENV: join(directory, "stubs.sh"),
        CALLS: join(directory, "calls"),
        MOUNTED: join(directory, "mounted"),
        IDENTITIES: options.identities ?? "     0 valid identities found",
        VERIFY: options.verify ?? "ok",
        GH_TOKEN: "fixture-token",
      },
    });
    const calls = readFileSync(join(directory, "calls"), "utf8").trim().split("\n");
    return {
      status: result.status,
      signal: result.signal,
      output: result.stdout + result.stderr,
      calls,
    };
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "gogmeet-dmg-script-"));
    project = join(directory, "a project");
    mkdirSync(project);
    copyFileSync(
      fileURLToPath(new URL("../../build-macOS-dmg.sh", import.meta.url)),
      join(project, "build-macOS-dmg.sh"),
    );
    writeFileSync(join(directory, "stubs.sh"), STUBS);
    writeFileSync(join(directory, "calls"), "");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("signs the ad-hoc app before the DMG is made from it", () => {
    const { status, output, calls } = build();

    expect(status, output).toBe(0);
    const steps = calls.filter((call) => /electron-builder --mac|^codesign|^hdiutil/.test(call));
    expect(steps).toEqual([
      expect.stringMatching(/--mac --dir --arm64 --publish never DISCOVERY=false$/),
      "codesign --force --deep --sign - dist/mac-arm64/GogMeet.app",
      expect.stringMatching(
        /--mac dmg --arm64 --prepackaged dist\/mac-arm64\/GogMeet\.app --publish never DISCOVERY=false$/,
      ),
      "codesign --force --sign - dist/GogMeet-1.0.0-arm64.dmg",
      expect.stringMatching(/^hdiutil attach dist\/GogMeet-1\.0\.0-arm64\.dmg -readonly -nobrowse /),
      expect.stringMatching(/^codesign --verify --deep --strict .*\/GogMeet\.app$/),
      expect.stringMatching(/^codesign -dvv .*\/GogMeet\.app$/),
      expect.stringMatching(/^hdiutil detach /),
    ]);
  });

  it("gives electron-builder the certificate name without its type", () => {
    const name = "Example Works Ltd (ABCDE12345)";
    const { status, output, calls } = build({
      identities: `  1) 0123456789ABCDEF "Developer ID Application: ${name}"\n     1 valid identities found`,
    });

    expect(status, output).toBe(0);
    const builds = calls.filter((call) => call.includes("electron-builder --mac"));
    expect(builds).toEqual([
      `bun x electron-builder --mac dmg --arm64 --publish never CSC_NAME=${name}`,
    ]);
    expect(calls.some((call) => call.startsWith("codesign --force"))).toBe(false);
  });

  it("checks the renamed DMG of an environment build", () => {
    const { status, output, calls } = build({ args: ["--environment", "beta"] });

    expect(status, output).toBe(0);
    expect(readdirSync(join(project, "dist"))).toContain("GogMeet-1.0.0-arm64-beta.dmg");
    expect(calls.join("\n")).toContain("hdiutil attach dist/GogMeet-1.0.0-arm64-beta.dmg ");
  });

  it.each(["fail", "interrupt"])("unmounts and exits with an error on %s", (verify) => {
    const { status, signal, output, calls } = build({ verify });

    expect(status === 0 && signal === null, output).toBe(false);
    expect(output).not.toContain("Done.");
    expect(calls.at(-1)).toMatch(/^hdiutil detach /);
    expect(existsSync(join(directory, "mounted"))).toBe(false);
  });
});
