/** Fastest of a few runs, so one busy moment on the machine does not count as work. */
function fastestMs(work: () => void): number {
  const runs = Array.from({ length: 5 }, () => {
    const start = performance.now();
    work();
    return performance.now() - start;
  });
  return Math.min(...runs);
}

/**
 * How much more one large input costs than the same amount of text in 64 small pieces.
 * Linear work gives about 1 whatever the machine speed, quadratic work gives up to 64.
 */
export function largeInputPenalty(
  makeInput: (size: number) => string,
  work: (input: string) => unknown,
): number {
  const pieces = 64;
  const large = makeInput(32_000);
  const small = makeInput(32_000 / pieces);
  const smallMs = fastestMs(() => {
    for (let i = 0; i < pieces; i++) work(small);
  });
  return fastestMs(() => work(large)) / smallMs;
}

/** Halfway between linear and quadratic on a log scale: a factor of eight of room on both sides. */
export const LINEAR_PENALTY_LIMIT = 8;
