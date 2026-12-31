import type * as FsPromises from "node:fs/promises";

/** Steps of a file operation a test can fail, hold open or count. */
export type FsStep = "read" | "write" | "flush" | "rename";

export interface FsHook {
  /** Runs at each step; throw to inject a failure, await to hold the step open. */
  at: ((step: FsStep, path: string) => void | Promise<void>) | undefined;
}

export function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

/** `node:fs/promises` that calls `hook.at` at the steps the local stores depend on. */
export function hookFs(actual: typeof FsPromises, hook: FsHook): typeof FsPromises {
  const hooked = {
    ...actual,
    async readFile(...args: Parameters<typeof actual.readFile>) {
      await hook.at?.("read", String(args[0]));
      return actual.readFile(...args);
    },
    async writeFile(path: string, data: string | Buffer, options?: { flush?: boolean }) {
      try {
        await hook.at?.("write", path);
      } catch (error) {
        // A full disk or a crash leaves part of the content behind.
        await actual.writeFile(path, data.slice(0, data.length / 2), options);
        throw error;
      }
      await actual.writeFile(path, data, options);
      if (options?.flush === true) await hook.at?.("flush", path);
    },
    async rename(from: string, to: string) {
      await hook.at?.("rename", from);
      return actual.rename(from, to);
    },
  };
  return hooked as typeof FsPromises;
}
