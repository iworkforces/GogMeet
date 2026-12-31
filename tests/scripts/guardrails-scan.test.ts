import { describe, it, expect, onTestFinished } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(process.cwd(), "scripts/guardrails-scan.mjs");

describe("guardrails-scan", () => {
  it("self-test validates deny-list patterns", () => {
    const result = spawnSync(process.execPath, [script, "--self-test"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/self-test.*ok/i);
  });

  it("scan of current tree exits 0 (clean)", () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
    });
    if (result.status !== 0) {
      console.error(result.stderr || result.stdout);
    }
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/clean/i);
  });
});

/** Runs the scan on a throwaway tree holding only the given files. */
function scanTree(files: Readonly<Record<string, string>>): { status: number | null; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), "gogmeet-guardrails-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const { status, stderr } = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  return { status, stderr };
}

/** `file:line` of every finding of one rule. */
function findingsOf(rule: string, stderr: string): string[] {
  return [...stderr.matchAll(/^\[guardrails:([^\]]+)\] (\S+:\d+):/gm)]
    .filter((match) => match[1] === rule)
    .map((match) => match[2] ?? "");
}

describe("raw sends to a renderer", () => {
  const RULE = "G7-raw-webContents-send";

  it("names the rule, file, line and typedSend for a direct send", () => {
    const { status, stderr } = scanTree({
      "src/main/windows/popover.ts": 'import x from "y";\n\nwin.webContents.send("a", 1);\n',
    });
    expect(status).toBe(1);
    expect(stderr).toMatch(
      /^\[guardrails:G7-raw-webContents-send\] src\/main\/windows\/popover\.ts:3: .*typedSend/m,
    );
  });

  it.each([
    ["event.sender", 'event.sender.send("a");'],
    ["an optional chain", 'win?.webContents?.send("a");'],
    ["a non-null assertion", 'win.webContents!.send("a");'],
    ["a destructured webContents", 'const { webContents } = win;webContents.send("a");'],
    ["an alias", 'const wc = win.webContents;wc.send("a");'],
    ["an alias with a fallback", 'const wc = win?.webContents ?? null;wc?.send("a");'],
    ["an alias of event.sender", 'const target = event.sender;target.send("a");'],
    ["a renamed destructured alias", 'const { webContents: page } = win;page.send("a");'],
    ["an alias kept in a field", 'this.page = win.webContents;this.page.send("a");'],
    ["a typed parameter", 'function push(wc: Electron.WebContents) { wc.send("a"); }'],
    ["a typed variable", 'let page: WebContents | null = null;page?.send("a");'],
  ])("rejects a send on %s", (_form, source) => {
    const { status, stderr } = scanTree({ "src/main/a.ts": source.replace(";", ";\n") });
    expect(status).toBe(1);
    expect(findingsOf(RULE, stderr)).toHaveLength(1);
  });

  it("finds a send that is split over several lines", () => {
    const { stderr } = scanTree({
      "src/main/a.ts": "function push() {\n  win.webContents\n    .send(\n      channel,\n    );\n}\n",
    });
    expect(findingsOf(RULE, stderr)).toEqual(["src/main/a.ts:2"]);
  });

  it("allows sends only in ipc-handlers/shared.ts", () => {
    const source = "export function typedSend(wc: Electron.WebContents) {\n  wc.send(channel);\n}\n";
    const { stderr } = scanTree({
      "src/main/ipc-handlers/shared.ts": source,
      "src/main/ipc-handlers/calendar.ts": source,
      "src/main/other/ipc-handlers/shared.ts": source,
    });
    expect(findingsOf(RULE, stderr).toSorted()).toEqual([
      "src/main/ipc-handlers/calendar.ts:2",
      "src/main/other/ipc-handlers/shared.ts:2",
    ]);
  });

  it("ignores unrelated send methods and mentions in comments", () => {
    const { status, stderr } = scanTree({
      "src/main/a.ts": [
        "// webContents.send(channel) belongs in typedSend",
        "/**",
        " * Wrapper for webContents.send(channel).",
        " */",
        "/* a block without stars:",
        "   event.sender.send(channel) */",
        "child.send(message); // not webContents.send(message)",
        "request.send(); mailSender.send(mail);",
        "typedSend(win.webContents, channel, payload);",
        "const same = owner.webContents === sender;",
        "win.webContents.on('will-navigate', onNavigate);",
        "webContents.sendInputEvent(input);",
      ].join("\n"),
      "src/preload/index.ts": 'webContents.send("not main");\n',
    });
    expect(stderr).toBe("");
    expect(status).toBe(0);
  });

  it("leaves the other rules as they were", () => {
    const { stderr } = scanTree({
      "src/main/a.ts": [
        'ipcMain.handle("x", run);',
        "// ipcMain.handle(x)",
        "shell.openExternal(url);",
        "const options = { nodeIntegration: true };",
      ].join("\n"),
      "src/main/ipc-handlers/shared.ts": 'ipcMain.handle("x", run);\n',
    });
    expect(
      [...stderr.matchAll(/^\[guardrails:([^\]]+)\] (\S+:\d+):/gm)].map((m) => `${m[1]} ${m[2]}`),
    ).toEqual([
      "G7-raw-ipcMain-handle src/main/a.ts:1",
      "G7-openExternal-allowlist src/main/a.ts:3",
      "O3-nodeIntegration-true src/main/a.ts:4",
    ]);
  });
});

describe("warnings and errors of the main process", () => {
  const RULE = "G15-unlogged-warning";

  it("rejects a console warning and the log library outside utils/log.ts", () => {
    const source = [
      'import log from "electron-log";',
      "import main from 'electron-log/main';",
      'console.warn("[tray] no icon");',
      "promise.catch(console.error);",
    ].join("\n");
    const { status, stderr } = scanTree({
      "src/main/tray.ts": source,
      "src/main/utils/log.ts": source,
      "src/renderer/index.ts": source,
    });
    expect(status).toBe(1);
    expect(findingsOf(RULE, stderr)).toEqual([1, 2, 3, 4].map((line) => `src/main/tray.ts:${line}`));
    expect(stderr).toContain("scoped logger");
  });

  it("allows debug output, scoped loggers and mentions in comments", () => {
    const { status, stderr } = scanTree({
      "src/main/a.ts": [
        "// console.error(problem) never reaches main.log",
        " * console.warn never reaches it, and 'electron-log' rotates it.",
        'console.log("[a] polled");',
        'console.debug("[a] stderr:", text);',
        'import { mainLog } from "./utils/log.js";',
        'mainLog.warn("tray-icon-missing");',
        "myconsole.error(problem);",
      ].join("\n"),
    });
    expect(stderr).toBe("");
    expect(status).toBe(0);
  });
});
