#!/usr/bin/env bun
/**
 * Dev orchestration: builds main+preload with rslib watch, starts rsbuild dev server,
 * then launches Electron — all coordinated with graceful shutdown.
 *
 * Electron starts only once the dev server answers with GogMeet's own page. A taken port, or a
 * watcher or server that stops before that, ends the run with an error.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { DEV_SERVER_PORT } from "../rsbuild.config.js";
import { isPortTaken, servesGogMeet } from "./dev-server.js";

const procs: ChildProcess[] = [];
let electronStarted = false;

const MAX_WAIT_MS = 30000; // Maximum time to wait for dev server
const POLL_INTERVAL_MS = 500;

function run(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
): ChildProcess {
  const proc = spawn(cmd, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  procs.push(proc);
  return proc;
}

/** Start something Electron needs. If it stops before Electron is up, there is nothing to wait for. */
function runForElectron(name: string, args: string[]) {
  run("bun", ["x", ...args]).on("exit", (code, signal) => {
    if (electronStarted) return;
    fail(`${name} stopped (${signal ?? `exit code ${code}`}) before Electron started`);
  });
}

function killAll() {
  for (const p of procs) {
    try {
      p.kill();
    } catch {}
  }
}

function fail(message: string): never {
  console.error(`[dev] ERROR: ${message}`);
  killAll();
  process.exit(1);
}

process.on("SIGINT", () => {
  killAll();
  process.exit(0);
});
process.on("SIGTERM", () => {
  killAll();
  process.exit(0);
});

async function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait for the dev server to serve our page, with timeout.
 */
async function waitForDevServer(
  port: number,
  maxWaitMs: number,
): Promise<boolean> {
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    if (await servesGogMeet(port)) {
      return true;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return false;
}

/**
 * Wait for build output files to exist.
 */
async function waitForBuildOutputs(maxWaitMs: number): Promise<boolean> {
  const startTime = Date.now();
  const requiredFiles = ["lib/main/index.cjs", "lib/preload/index.cjs"];

  while (Date.now() - startTime < maxWaitMs) {
    const allExist = requiredFiles.every((f) => existsSync(f));
    if (allExist) {
      return true;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return false;
}

async function main() {
  // Before anything is cleaned or started: the port may belong to a running GogMeet dev session.
  if (await isPortTaken(DEV_SERVER_PORT)) {
    fail(
      `Port ${DEV_SERVER_PORT} is already in use. Stop the server on it and run this again.`,
    );
  }

  // Clean stale build outputs from previous runs to prevent race condition:
  // waitForBuildOutputs only checks file existence, so old artifacts from a prior
  // session would cause it to return immediately — launching Electron before the
  // current rslib watch builds finish, leading to stale-code loading, renderer
  // crashes, and infinite watcher rebuild loops.
  for (const dir of ["lib/main", "lib/preload"]) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log("[dev] Starting rslib watch for main process...");
  runForElectron("rslib watch for main", ["rslib", "build", "--watch", "-c", "rslib.config.ts"]);

  console.log("[dev] Starting rslib watch for preload...");
  runForElectron("rslib watch for preload", [
    "rslib",
    "build",
    "--watch",
    "-c",
    "rslib.config.preload.ts",
  ]);

  console.log("[dev] Starting rsbuild dev server for renderer...");
  runForElectron(`rsbuild dev server on port ${DEV_SERVER_PORT}`, ["rsbuild", "dev"]);

  // Wait for build outputs to exist
  console.log("[dev] Waiting for build outputs...");
  const buildReady = await waitForBuildOutputs(MAX_WAIT_MS);
  if (!buildReady) {
    fail("Build outputs not found after 30s");
  }
  console.log("[dev] Build outputs ready.");

  // Wait for dev server to be actually responding
  console.log(`[dev] Waiting for dev server on port ${DEV_SERVER_PORT}...`);
  const serverReady = await waitForDevServer(DEV_SERVER_PORT, MAX_WAIT_MS);
  if (!serverReady) {
    fail(`Port ${DEV_SERVER_PORT} does not serve GogMeet's page after 30s`);
  }
  console.log("[dev] Dev server is ready.");

  // Small additional delay to ensure server is fully initialized
  await sleep(500);

  console.log("[dev] Launching Electron...");
  electronStarted = true;
  const electron = run("bun", ["x", "electron", ".", "--disable-gpu-sandbox"], {
    ELECTRON_ENABLE_LOGGING: "1",
    VITE_DEV_SERVER_URL: `http://localhost:${DEV_SERVER_PORT}`,
  });

  electron.on("exit", (code) => {
    console.log(`[dev] Electron exited (${code}). Shutting down...`);
    killAll();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error("[dev] Fatal:", err);
  killAll();
  process.exit(1);
});
