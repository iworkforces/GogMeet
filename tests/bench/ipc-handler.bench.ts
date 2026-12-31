import { describe, test, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/domain/entities/settings.js";
import { benchRun } from "./bench-run.js";

vi.mock("electron", () => ({
  ipcMain: {
    handle: (_channel: string, _handler: (...args: unknown[]) => unknown): void => {},
  },
}));

const { typedHandle } = await import("../../src/main/ipc-handlers/shared.js");

describe("ipc handler benchmark", () => {
  test("typedHandle/settings:get registration", async ({ bench }) => {
    await bench("typedHandle/settings:get registration", () => {
      typedHandle("settings:get", () => DEFAULT_SETTINGS);
    }).run(benchRun());
  });
});
