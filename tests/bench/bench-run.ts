import type { BenchCompareOptions } from "vitest";

/**
 * Options for one benchmark run. With `GOGMEET_BENCH_SMOKE=1` every benchmark runs once, which
 * proves that it still starts and measures nothing.
 */
export function benchRun(options: BenchCompareOptions = {}): BenchCompareOptions {
  return process.env["GOGMEET_BENCH_SMOKE"] === "1"
    ? { iterations: 1, time: 0, warmup: false }
    : options;
}