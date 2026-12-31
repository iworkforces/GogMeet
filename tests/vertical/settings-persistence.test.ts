import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultCalendarUiState } from "../../src/domain/entities/calendar-ui-state.js";
import { DEFAULT_SETTINGS } from "../../src/domain/entities/settings.js";
import type { AppSettings } from "../../src/domain/entities/settings.js";
import type { Api } from "../../src/preload/index.js";
import { IPC_CHANNELS } from "../../src/shared/ipc-channels.js";

const loopback = await vi.hoisted(async () => {
  const { runInNewContext } = await import("node:vm");
  type InvokeHandler = (event: object, ...args: readonly unknown[]) => unknown;
  type RendererListener = (event: object, payload: unknown) => void;
  const handlers = new Map<string, InvokeHandler>();
  const listeners = new Map<string, Set<RendererListener>>();
  const paths = { userData: "" };
  return {
    handlers,
    listeners,
    paths,
    electron: {
      app: {
        getAppPath: () => "/app",
        getPath: () => paths.userData,
        getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
        setLoginItemSettings: vi.fn(),
        isPackaged: false,
      },
      contextBridge: {
        exposeInMainWorld: (key: string, value: object) => {
          Object.defineProperty(window, key, { configurable: true, value });
        },
        executeInMainWorld: (script: {
          readonly func: (...args: readonly unknown[]) => unknown;
          readonly args?: readonly unknown[];
        }) => {
          const world = { args: script.args ?? [], window, document };
          runInNewContext(`(${script.func.toString()})(...args)`, world);
          Object.defineProperty(window, "api", {
            configurable: true,
            value: Reflect.get(world, "api"),
          });
        },
      },
      ipcMain: {
        handle: (channel: string, handler: InvokeHandler) => handlers.set(channel, handler),
      },
      ipcRenderer: {
        invoke: vi.fn(async (channel: string, ...args: readonly unknown[]) => {
          const handler = handlers.get(channel);
          if (handler === undefined) throw new Error(`No loopback handler for ${channel}`);
          return handler({ senderFrame: { url: "http://localhost:5173/settings.html" } }, ...args);
        }),
        on: (channel: string, listener: RendererListener) => {
          const channelListeners = listeners.get(channel) ?? new Set<RendererListener>();
          channelListeners.add(listener);
          listeners.set(channel, channelListeners);
        },
        removeListener: (channel: string, listener: RendererListener) => {
          listeners.get(channel)?.delete(listener);
        },
        send: vi.fn(),
      },
      Notification: vi.fn(),
      safeStorage: {
        isAsyncEncryptionAvailable: async () => false,
        encryptStringAsync: vi.fn(),
        decryptStringAsync: vi.fn(),
      },
      shell: { openExternal: vi.fn(async () => undefined) },
    },
  };
});

vi.mock("electron", () => loopback.electron);

const documentListeners: Array<{
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly options: boolean | AddEventListenerOptions | undefined;
}> = [];
let removeDocumentListeners: (() => void) | null = null;
let originalApiDescriptor: PropertyDescriptor | undefined;

afterEach(async () => {
  window.dispatchEvent(new Event("unload"));
  removeDocumentListeners?.();
  removeDocumentListeners = null;
  documentListeners.length = 0;
  loopback.handlers.clear();
  loopback.listeners.clear();
  document.body.replaceChildren();
  document.getElementById("app-icon-aurora-styles")?.remove();
  if (originalApiDescriptor === undefined) Reflect.deleteProperty(window, "api");
  else Object.defineProperty(window, "api", originalApiDescriptor);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
  if (loopback.paths.userData) {
    await rm(loopback.paths.userData, { recursive: true, force: true });
    loopback.paths.userData = "";
  }
});

describe("settings persistence vertical path", () => {
  /** The real settings page, preload, handlers and JSON store around scheduler spies. */
  async function openSettings(initial: AppSettings) {
    vi.useFakeTimers();
    vi.resetModules();
    originalApiDescriptor = Object.getOwnPropertyDescriptor(window, "api");
    loopback.paths.userData = await mkdtemp(join(tmpdir(), "gogmeet-settings-persistence-"));
    const settingsPath = join(loopback.paths.userData, "settings.json");
    document.body.innerHTML = '<div id="app"></div>';
    const initialized = Promise.withResolvers<void>();
    const nativeAdd = document.addEventListener.bind(document);
    const nativeRemove = document.removeEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "DOMContentLoaded" || type === "visibilitychange") {
        documentListeners.push({ type, listener, options });
      }
      nativeAdd(type, listener, options);
      if (type === "visibilitychange") initialized.resolve();
    });
    removeDocumentListeners = () => {
      for (const { type, listener, options } of documentListeners) {
        nativeRemove(type, listener, options);
      }
    };
    const [
      { createJsonSettingsStore },
      { registerSettingsHandlers },
      { registerCalendarHandlers },
      { testAppGraph },
    ] = await Promise.all([
      import("../../src/main/infrastructure/settings/json-settings-store.js"),
      import("../../src/main/ipc-handlers/settings.js"),
      import("../../src/main/ipc-handlers/calendar.js"),
      import("../helpers/app-graph.js"),
    ]);
    const store = createJsonSettingsStore();
    await store.save(initial);
    const restart = vi.fn();
    const forcePoll = vi.fn(async () => null);
    const graph = testAppGraph({
      settings: store,
      scheduler: { restart, forcePoll },
      calendar: { getUiState: () => ({ ...defaultCalendarUiState(), oauthConfigured: true }) },
    });
    const send = vi.fn((channel: string, payload: unknown) => {
      for (const listener of loopback.listeners.get(channel) ?? []) listener({}, payload);
    });
    registerSettingsHandlers(
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send },
      }.As<BrowserWindow>(),
      graph,
    );
    registerCalendarHandlers(graph);
    await import("../../src/preload/index.js");
    await import("../../src/renderer/settings/index.js");
    const domContentLoaded = documentListeners.find(
      ({ type }) => type === "DOMContentLoaded",
    )?.listener;
    if (domContentLoaded === undefined)
      throw new Error("Settings renderer did not register initialization");
    const event = new Event("DOMContentLoaded");
    if (typeof domContentLoaded === "function") domContentLoaded.call(document, event);
    else domContentLoaded.handleEvent(event);
    await initialized.promise;
    const { api } = window.As<Window & { readonly api: Api }>();
    return { api, graph, send, restart, forcePoll, settingsPath };
  }

  it("rejects real storage failures, restores the committed toggle, and recovers without reloading", async () => {
    const { api, graph, send, restart, forcePoll, settingsPath } = await openSettings({
      ...DEFAULT_SETTINGS,
    });
    const pushedSettings = vi.fn();
    const unsubscribe = api.settings.onChanged(pushedSettings);

    await rm(settingsPath);
    await mkdir(settingsPath);
    await expect(
      api.settings.set({ openBeforeMinutes: 2, launchAtLogin: true, showTomorrowMeetings: false }),
    ).rejects.toMatchObject({ code: "EISDIR" });
    const toggle = document.getElementById("launch-at-login-toggle");
    if (!(toggle instanceof HTMLInputElement)) throw new Error("Missing launch-at-login toggle");
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(document.querySelector(".settings-error")?.textContent).toContain("EISDIR");
      expect(toggle.checked).toBe(false);
    });
    const restoredToggle = document.getElementById("launch-at-login-toggle");
    if (!(restoredToggle instanceof HTMLInputElement)) throw new Error("Missing restored toggle");
    expect(restoredToggle.checked).toBe(false);
    expect(document.querySelector(".save-indicator.visible")).toBeNull();
    expect(document.getElementById("launch-save-indicator")?.textContent).not.toContain("Saved");
    expect(graph.settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(await api.settings.get()).toEqual(DEFAULT_SETTINGS);
    expect(send).not.toHaveBeenCalled();
    expect(pushedSettings).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(forcePoll).not.toHaveBeenCalled();
    expect(loopback.electron.app.setLoginItemSettings).not.toHaveBeenCalled();

    await rm(settingsPath, { recursive: true });
    restoredToggle.checked = true;
    restoredToggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(document.getElementById("launch-save-indicator")?.textContent).toBe("Saved");
      expect(pushedSettings).toHaveBeenCalledOnce();
    });
    const committed = { ...DEFAULT_SETTINGS, launchAtLogin: true };
    expect(restoredToggle.checked).toBe(true);
    expect(graph.settings.get()).toEqual(committed);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(committed);
    expect(pushedSettings).toHaveBeenCalledWith(committed);
    expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.SETTINGS_CHANGED, committed);
    expect(loopback.electron.app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
      openAtLogin: true,
    });
    expect(restart).not.toHaveBeenCalled();
    expect(forcePoll).not.toHaveBeenCalled();
    expect(document.getElementById("settings-main")?.hasAttribute("aria-busy")).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(document.getElementById("launch-save-indicator")?.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  it("restarts the scheduler once for a typed time and not at all for an unchanged one", async () => {
    const initial = { ...DEFAULT_SETTINGS, quietHoursEnabled: true };
    const { graph, send, restart, forcePoll, settingsPath } = await openSettings(initial);
    const input = document.getElementById("quiet-hours-start");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing quiet hours start");
    // Chromium reports a full value as a change after every digit, before the key is released.
    const type = (values: readonly string[]) => {
      input.focus();
      for (const value of values) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
        input.value = value;
        input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new Event("change"));
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "0" }));
      }
      input.blur();
    };

    // When a time that ends where it started is typed first, then a new one.
    type(["02:00", initial.quietHoursStart]);
    type(["02:00", "23:00", "23:03", "23:30"]);
    await vi.waitFor(() =>
      expect(document.getElementById("quiet-start-save-indicator")?.textContent).toBe("Saved"),
    );

    // Then only the new time reached the store and the scheduler, once.
    const committed = { ...initial, quietHoursStart: "23:30" };
    expect(graph.settings.get()).toEqual(committed);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(committed);
    expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.SETTINGS_CHANGED, committed);
    expect(restart).toHaveBeenCalledOnce();
    expect(forcePoll).not.toHaveBeenCalled();
    expect(document.getElementById("quiet-hours-start")).toBe(input);
  });
});
