/**
 * notarize.cjs — Apple notarization + stapling for macOS builds
 *
 * Sole notarization owner (mac.notarize remains false in electron-builder.yml).
 * Runs after signing so the stapled ticket is present before DMG/ZIP containers.
 *
 * Calls notarytool directly, because processing goes on at Apple when our side
 * stops waiting: a later attempt picks up the same submission instead of sending
 * the app again. Rejections and wrong credentials end the build at once.
 *
 * Required environment variables:
 * - APPLE_ID
 * - APPLE_TEAM_ID
 * - APPLE_APP_SPECIFIC_PASSWORD (preferred) or APPLE_APP_PASSWORD (legacy)
 */
const { execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * The macOS job may take 60 minutes and calls this hook twice in a row, for arm64
 * and x64. tests/main/notarize.test.ts checks that this leaves time to package.
 */
const LIMITS = {
  totalMs: 20 * MINUTE,
  zipMs: 2 * MINUTE,
  attempts: 3,
  attemptMs: 5 * MINUTE,
  /** Part of an attempt that is kept free to ask for the result after waiting. */
  statusMs: 30 * SECOND,
  /** Doubles after every attempt. */
  retryDelayMs: 30 * SECOND,
  stapleAttempts: 4,
  stapleMs: 30 * SECOND,
  /** Doubles after every attempt, while the ticket spreads through Apple's CDN. */
  stapleDelayMs: 10 * SECOND,
};

/** A failure that comes back on every attempt, such as wrong credentials. */
class PermanentError extends Error {}

class TimeoutError extends Error {}

const systemTools = {
  env: process.env,
  exists: existsSync,
  now: Date.now,
  sleep,
  run: (command, args, { timeoutMs }) =>
    new Promise((resolve) => {
      const options = { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 };
      execFile(command, args, options, (error, stdout, stderr) => {
        const timedOut = error?.killed === true;
        // A command that never started has no output, only the error message.
        const details = error && !timedOut && !stdout && !stderr ? error.message : stderr;
        resolve({ code: error ? 1 : 0, stdout, stderr: details, timedOut });
      });
    }),
};

async function notarizeApp({ appPath, appName, credentials, tools }) {
  const deadline = tools.now() + LIMITS.totalMs;
  const redact = (text) =>
    Object.values(credentials).reduce((result, secret) => result.replaceAll(secret, "***"), text);
  const outputOf = (result) => redact(`${result.stdout}\n${result.stderr}`.trim());

  const run = async (command, args, end) => {
    const timeoutMs = Math.min(end, deadline) - tools.now();
    if (timeoutMs <= 0) {
      throw new PermanentError(
        `Notarization did not finish within ${LIMITS.totalMs / MINUTE} minutes`,
      );
    }
    return tools.run(command, args, { timeoutMs });
  };

  const notarytool = async (args, end) => {
    const result = await run(
      "xcrun",
      [
        "notarytool",
        ...args,
        "--apple-id",
        credentials.appleId,
        "--password",
        credentials.password,
        "--team-id",
        credentials.teamId,
        "--output-format",
        "json",
      ],
      end,
    );
    if (result.timedOut) throw new TimeoutError(`notarytool ${args[0]} timed out`);
    if (result.code !== 0) {
      const message = `notarytool ${args[0]} failed: ${outputOf(result)}`;
      const status = Number(/HTTP status code: (\d{3})/.exec(message)?.[1] ?? 0);
      const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
      throw permanent ? new PermanentError(message) : new Error(message);
    }
    return redact(result.stdout);
  };

  const directory = await mkdtemp(join(tmpdir(), "gogmeet-notarize-"));
  try {
    // The unique name finds this upload again in Apple's submission history.
    const archiveName = `${appName}-${randomUUID()}.zip`;
    const archivePath = join(directory, archiveName);
    const zip = await run(
      "ditto",
      ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, archivePath],
      tools.now() + LIMITS.zipMs,
    );
    if (zip.code !== 0) throw new Error(`Could not zip ${appName} for Apple: ${outputOf(zip)}`);

    await waitUntilAccepted({ archiveName, archivePath, notarytool, tools });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  for (const action of ["staple", "validate"]) {
    await retry({
      attempts: LIMITS.stapleAttempts,
      delayMs: LIMITS.stapleDelayMs,
      label: `stapler ${action}`,
      tools,
      attempt: async () => {
        const result = await run(
          "xcrun",
          ["stapler", action, appPath],
          tools.now() + LIMITS.stapleMs,
        );
        if (result.code !== 0) throw new Error(result.timedOut ? "timed out" : outputOf(result));
      },
    });
  }
}

async function waitUntilAccepted({ archiveName, archivePath, notarytool, tools }) {
  let id = null;
  let uploadTimedOut = false;

  await retry({
    attempts: LIMITS.attempts,
    delayMs: LIMITS.retryDelayMs,
    label: "Notarization",
    tools,
    attempt: async () => {
      const end = tools.now() + LIMITS.attemptMs;

      if (id === null && uploadTimedOut) {
        const { history } = JSON.parse(await notarytool(["history"], end));
        id = history.find((submission) => submission.name === archiveName)?.id ?? null;
      }
      if (id === null) {
        try {
          uploadTimedOut = false;
          ({ id } = JSON.parse(await notarytool(["submit", archivePath, "--no-wait"], end)));
        } catch (error) {
          uploadTimedOut = error instanceof TimeoutError;
          throw error;
        }
        console.log(`[notarize] Submission ${id} uploaded`);
      }

      const waitEnd = end - LIMITS.statusMs;
      try {
        const seconds = Math.max(1, Math.floor((waitEnd - tools.now()) / SECOND));
        await notarytool(["wait", id, "--timeout", `${seconds}s`], waitEnd);
      } catch (error) {
        // `wait` also fails when its time is up, so only `info` knows the state.
        if (error instanceof PermanentError) throw error;
        console.warn(`[notarize] ${error.message}`);
      }

      const { status } = JSON.parse(await notarytool(["info", id], end));
      if (status === "Accepted") return;
      if (status === "In Progress") throw new Error(`submission ${id} is still in progress`);
      const log = await notarytool(["log", id], end).catch(
        (error) => `Apple's log is not available: ${error.message}`,
      );
      throw new PermanentError(`Apple did not accept submission ${id} (${status}):\n${log}`);
    },
  });
}

async function retry({ attempts, delayMs, label, tools, attempt }) {
  for (let number = 1; ; number++) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof PermanentError) throw error;
      if (number === attempts) {
        throw new Error(`${label} failed after ${attempts} attempts: ${error.message}`);
      }
      const pauseMs = delayMs * 2 ** (number - 1);
      console.warn(
        `[notarize] ${label}, attempt ${number} of ${attempts}: ${error.message}; next in ${pauseMs / SECOND}s`,
      );
      await tools.sleep(pauseMs);
    }
  }
}

module.exports = async function notarizing(context, tools = systemTools) {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName !== "darwin") {
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = `${appOutDir}/${appName}.app`;
  const appleId = tools.env["APPLE_ID"];
  const teamId = tools.env["APPLE_TEAM_ID"];
  const password = tools.env["APPLE_APP_SPECIFIC_PASSWORD"] || tools.env["APPLE_APP_PASSWORD"];

  // electron-builder says nothing about a missing identity when it has a custom sign hook.
  if (!tools.exists(join(appPath, "Contents", "_CodeSignature"))) {
    console.warn("[notarize] The app is not signed");
  }

  if (!appleId || !teamId || !password) {
    console.warn(
      "[notarize] Skipping: APPLE_ID, APPLE_TEAM_ID, or APPLE_APP_SPECIFIC_PASSWORD not set",
    );
    return;
  }

  if (!tools.env["APPLE_APP_SPECIFIC_PASSWORD"]) {
    console.warn("[notarize] Using legacy APPLE_APP_PASSWORD; prefer APPLE_APP_SPECIFIC_PASSWORD");
  }

  console.log(`[notarize] Notarizing ${appPath}...`);
  await notarizeApp({ appPath, appName, credentials: { appleId, password, teamId }, tools });
  console.log("[notarize] Notarize + staple complete");
};
module.exports.LIMITS = LIMITS;
