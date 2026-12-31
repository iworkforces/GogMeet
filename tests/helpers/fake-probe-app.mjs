/**
 * Stand-in for the packaged app: a real process that behaves the way FAKE_PROBE says.
 * It reports to FAKE_PROBE_PORT, so a test can wait for events instead of sleeping, and it
 * ends with that connection, so a failed test leaves no process behind.
 */
import { spawn } from "node:child_process";
import { copyFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const userDataDir = process.argv
  .find((arg) => arg.startsWith("--user-data-dir="))
  ?.slice("--user-data-dir=".length);
const mode = process.env["GOGMEET_PERF_PROBE"];
const behaviour = process.env["FAKE_PROBE"] ?? "finish";

/** Publish `<FAKE_PROBE_TRACES>/<mode>.jsonl` where the packaged app would write its trace. */
function writeTrace() {
  copyFileSync(
    join(process.env["FAKE_PROBE_TRACES"], `${mode}.jsonl`),
    join(userDataDir, "gogmeet-perf-trace-v1.jsonl"),
  );
}

const port = process.env["FAKE_PROBE_PORT"];
const socket = port === undefined ? undefined : connect(Number(port), "127.0.0.1");
socket?.on("close", () => process.exit(1));
const report = (event) => socket?.write(`${event}\n`);

switch (behaviour) {
  case "finish":
    writeTrace();
    process.exit(0);
    break;
  case "no-trace":
    process.exit(0);
    break;
  case "refuse":
    process.exit(2);
    break;
  case "fail":
    process.exit(1);
    break;
  case "killed-from-outside":
    process.kill(process.pid, "SIGTERM");
    break;
  case "finish-when-told":
    socket.on("data", () => {
      writeTrace();
      process.exit(0);
    });
    break;
  case "quit-on-sigterm":
    process.on("SIGTERM", () => {
      writeTrace();
      process.exit(0);
    });
    break;
  case "ignore-sigterm":
    process.on("SIGTERM", () => report("sigterm"));
    break;
  case "with-helper-process":
    spawn(process.execPath, [process.argv[1]], {
      env: { ...process.env, FAKE_PROBE: "ignore-sigterm" },
      stdio: "ignore",
    });
    break;
  default:
    throw new Error(`unknown FAKE_PROBE ${behaviour}`);
}
report(`ready ${process.pid}`);
// Stay alive without a port as well; a hung app does not end by itself.
if (socket === undefined) setInterval(() => undefined, 60_000);