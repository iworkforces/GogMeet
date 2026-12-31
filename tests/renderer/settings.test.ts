import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/domain/entities/settings.js";
import type { AppSettings } from "../../src/domain/entities/settings.js";
import {
  defaultCalendarUiState,
  type CalendarUiState,
} from "../../src/domain/entities/calendar-ui-state.js";

/**
 * Tests for settings/index.ts
 *
 * The settings module loads settings via window.api.settings.get(),
 * renders a form with dropdown and toggles, and saves on change.
 * Every test loads the real module and drives its rendered controls.
 */

describe("settings/index.ts", () => {
  const documentListeners: Array<{
    readonly type: string;
    readonly listener: EventListenerOrEventListenerObject;
    readonly options: boolean | AddEventListenerOptions | undefined;
  }> = [];
  const removeEventListener = document.removeEventListener.bind(document);

  function removeRendererListeners(): void {
    for (const { type, listener, options } of documentListeners) {
      removeEventListener(type, listener, options);
    }
    documentListeners.length = 0;
  }

  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    vi.restoreAllMocks();
    vi.useFakeTimers();
    const addEventListener = document.addEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "DOMContentLoaded" || type === "visibilitychange") {
        documentListeners.push({ type, listener, options });
      }
      addEventListener(type, listener, options);
    });
  });

  afterEach(() => {
    removeRendererListeners();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
    document.getElementById("app-icon-aurora-styles")?.remove();
  });

  async function loadSettingsRenderer(
    setSettings: (partial: Partial<AppSettings>) => Promise<AppSettings>,
    options?: {
      getSettings?: () => Promise<AppSettings>;
      getUiState?: () => Promise<unknown>;
      onChanged?: (cb: (s: AppSettings) => void) => () => void;
      requestPermission?: () => Promise<"granted">;
    },
  ): Promise<void> {
    removeRendererListeners();
    vi.clearAllTimers();
    vi.resetModules();
    const onChanged =
      options?.onChanged ??
      vi.fn((cb: (s: AppSettings) => void) => {
        void cb;
        return () => undefined;
      });
    vi.stubGlobal("api", {
      settings: {
        get:
          options?.getSettings ??
          vi.fn<() => Promise<AppSettings>>().mockResolvedValue({ ...DEFAULT_SETTINGS }),
        set: setSettings,
        onChanged,
      },
      calendar: {
        requestPermission: options?.requestPermission,
        getUiState:
          options?.getUiState ??
          vi.fn().mockResolvedValue({
            permission: "not-determined",
            phase: "disconnected",
            lastError: null,
            accountEmail: null,
            events: null,
            offline: false,
            oauthConfigured: true,
          }),
      },
    });

    await import("../../src/renderer/settings/index.js");
    document.dispatchEvent(new Event("DOMContentLoaded"));

    await vi.waitFor(() => {
      expect(document.getElementById("open-before-select")).toBeInstanceOf(HTMLSelectElement);
    });
  }

  function getOpenBeforeSelect(): HTMLSelectElement {
    const select = document.getElementById("open-before-select");
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error("settings renderer did not render the open-before dropdown");
    }
    return select;
  }

  function getLaunchAtLoginToggle(): HTMLInputElement {
    const toggle = document.getElementById("launch-at-login-toggle");
    if (!(toggle instanceof HTMLInputElement)) {
      throw new Error("settings renderer did not render the launch-at-login toggle");
    }
    return toggle;
  }

  function getToggle(id: string): HTMLInputElement {
    const toggle = document.getElementById(id);
    if (!(toggle instanceof HTMLInputElement)) throw new Error(`Missing toggle ${id}`);
    return toggle;
  }

  function refreshWhenVisible(): void {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("keeps controls wired after a successful dropdown save rerender", async () => {
    const updatedAfterDropdown = { ...DEFAULT_SETTINGS, openBeforeMinutes: 2 };
    const updatedAfterToggle = { ...updatedAfterDropdown, launchAtLogin: true };
    const setSettings = vi
      .fn<(partial: Partial<AppSettings>) => Promise<AppSettings>>()
      .mockResolvedValueOnce(updatedAfterDropdown)
      .mockResolvedValueOnce(updatedAfterToggle);

    await loadSettingsRenderer(setSettings);

    const initialSelect = getOpenBeforeSelect();
    initialSelect.value = "2";
    initialSelect.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(setSettings).toHaveBeenCalledTimes(1);
    });

    const rerenderedSelect = getOpenBeforeSelect();
    expect(rerenderedSelect).not.toBe(initialSelect);

    const rerenderedToggle = getLaunchAtLoginToggle();
    rerenderedToggle.checked = true;
    rerenderedToggle.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(setSettings).toHaveBeenCalledTimes(2);
    });
    expect(setSettings).toHaveBeenNthCalledWith(2, { launchAtLogin: true });
  });

  it("keeps controls wired after a failed dropdown save rerender", async () => {
    const saveError = new Error("Settings save failed");
    const updatedAfterToggle = { ...DEFAULT_SETTINGS, launchAtLogin: true };
    const setSettings = vi
      .fn<(partial: Partial<AppSettings>) => Promise<AppSettings>>()
      .mockRejectedValueOnce(saveError)
      .mockResolvedValueOnce(updatedAfterToggle);

    await loadSettingsRenderer(setSettings);

    const initialSelect = getOpenBeforeSelect();
    initialSelect.value = "2";
    initialSelect.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(document.querySelector(".settings-error")?.textContent).toBe(saveError.message);
    });

    const rerenderedSelect = getOpenBeforeSelect();
    expect(rerenderedSelect).not.toBe(initialSelect);

    const rerenderedToggle = getLaunchAtLoginToggle();
    rerenderedToggle.checked = true;
    rerenderedToggle.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(setSettings).toHaveBeenCalledTimes(2);
    });
    expect(setSettings).toHaveBeenNthCalledWith(2, { launchAtLogin: true });
  });

  it("connect and disconnect calendar buttons update UI state", async () => {
    vi.resetModules();
    document.body.innerHTML = '<div id="app"></div>';
    let phase: "disconnected" | "connected" = "disconnected";
    const getUiState = vi.fn().mockImplementation(async () => {
      if (phase === "connected") {
        return {
          permission: "granted",
          phase: "ready",
          lastError: null,
          accountEmail: "u@example.com",
          events: [],
          offline: false,
          oauthConfigured: true,
        };
      }
      return {
        permission: "not-determined",
        phase: "disconnected",
        lastError: null,
        accountEmail: null,
        events: null,
        offline: false,
        oauthConfigured: true,
      };
    });
    const requestPermission = vi.fn().mockImplementation(async () => {
      phase = "connected";
      return "granted";
    });
    const disconnect = vi.fn().mockImplementation(async () => {
      phase = "disconnected";
    });
    vi.stubGlobal("api", {
      settings: {
        get: vi.fn().mockResolvedValue({ ...DEFAULT_SETTINGS }),
        set: vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
          ...DEFAULT_SETTINGS,
          ...p,
        })),
        onChanged: vi.fn(() => () => undefined),
      },
      calendar: {
        getUiState,
        requestPermission,
        disconnect,
      },
    });
    await import("../../src/renderer/settings/index.js");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    await vi.waitFor(() => {
      expect(document.getElementById("calendar-connect-btn")).toBeTruthy();
    });
    document.getElementById("calendar-connect-btn")!.click();
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.getElementById("calendar-disconnect-btn")).toBeTruthy());
    expect(document.getElementById("calendar-disconnect-btn")?.textContent).toMatch(/Disconnect/);
    document.getElementById("calendar-disconnect-btn")!.click();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalled());
    await vi.waitFor(() => expect(document.getElementById("calendar-connect-btn")).toBeTruthy());
  });

  it("renders timing controls and section structure", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings);
    expect(document.getElementById("section-calendar")?.textContent).toBe("Calendar");
    expect(document.getElementById("section-joining")?.textContent).toBe("Joining Meetings");
    expect(document.getElementById("section-display")?.textContent).toBe("Tray Menu");
    expect(document.getElementById("section-general")?.textContent).toBe("General");
    expect(document.getElementById("alert-lead-select")).toBeInstanceOf(HTMLSelectElement);
    expect(document.getElementById("late-join-select")).toBeInstanceOf(HTMLSelectElement);
    expect(document.getElementById("quiet-hours-start")).toBeInstanceOf(HTMLInputElement);
    expect(document.getElementById("quiet-hours-end")).toBeInstanceOf(HTMLInputElement);
    const openBefore = getOpenBeforeSelect();
    expect([...openBefore.options].map((o) => o.value)).toEqual(
      Array.from({ length: 11 }, (_, i) => String(i)),
    );
    expect(openBefore.options[0]?.textContent).toBe("At start");
  });

  it("saves alert lead and late join selects", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings);
    const lead = document.getElementById("alert-lead-select");
    expect(lead).toBeInstanceOf(HTMLSelectElement);
    if (lead instanceof HTMLSelectElement) {
      lead.value = "120";
      lead.dispatchEvent(new Event("change"));
    }
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledWith({ alertLeadSeconds: 120 }));

    const late = document.getElementById("late-join-select");
    expect(late).toBeInstanceOf(HTMLSelectElement);
    if (late instanceof HTMLSelectElement) {
      late.value = "5";
      late.dispatchEvent(new Event("change"));
    }
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledWith({ lateJoinGraceMinutes: 5 }));
  });

  it("saves quiet-hours times when enabled", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      quietHoursEnabled: true,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, {
      getSettings: vi.fn().mockResolvedValue({
        ...DEFAULT_SETTINGS,
        quietHoursEnabled: true,
      }),
    });
    const start = document.getElementById("quiet-hours-start");
    expect(start).toBeInstanceOf(HTMLInputElement);
    if (start instanceof HTMLInputElement) {
      expect(start.disabled).toBe(false);
      start.value = "21:30";
      start.dispatchEvent(new Event("change"));
    }
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledWith({ quietHoursStart: "21:30" }));

    const end = document.getElementById("quiet-hours-end");
    if (end instanceof HTMLInputElement) {
      end.value = "06:15";
      end.dispatchEvent(new Event("change"));
    }
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledWith({ quietHoursEnd: "06:15" }));
  });

  it("reverts invalid quiet-hours time input", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      quietHoursEnabled: true,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, {
      getSettings: vi.fn().mockResolvedValue({
        ...DEFAULT_SETTINGS,
        quietHoursEnabled: true,
        quietHoursStart: "22:00",
      }),
    });
    const start = document.getElementById("quiet-hours-start");
    if (start instanceof HTMLInputElement) {
      start.value = "not-a-time";
      start.dispatchEvent(new Event("change"));
      expect(start.value).toBe("22:00");
    }
    expect(setSettings).not.toHaveBeenCalled();
  });

  type TimeFieldId = "quiet-hours-start" | "quiet-hours-end";

  function getTimeInput(id: TimeFieldId): HTMLInputElement {
    const input = document.getElementById(id);
    if (!(input instanceof HTMLInputElement)) throw new Error(`Missing time input ${id}`);
    return input;
  }

  /**
   * One key as Chromium reports it: when the key moves the value, `input` and `change` both
   * fire between keydown and keyup. jsdom sends none of this by itself.
   */
  function pressKey(input: HTMLInputElement, key: string, value?: string): void {
    input.dispatchEvent(new KeyboardEvent("keydown", { key }));
    if (value !== undefined) {
      input.value = value;
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new Event("change"));
    }
    input.dispatchEvent(new KeyboardEvent("keyup", { key }));
  }

  function type2300(input: HTMLInputElement): void {
    pressKey(input, "2", "02:00");
    pressKey(input, "3", "23:00");
    pressKey(input, "0");
    pressKey(input, "0");
  }

  function hideWindow(): void {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  const finishEdit = {
    blur: (input: HTMLInputElement) => input.blur(),
    Enter: (input: HTMLInputElement) => pressKey(input, "Enter"),
    "closing the window": hideWindow,
  } as const;
  const finishers = Object.keys(finishEdit) as (keyof typeof finishEdit)[];

  async function loadQuietHours(
    options: Parameters<typeof loadSettingsRenderer>[1] = {},
  ): Promise<ReturnType<typeof vi.fn<(partial: Partial<AppSettings>) => Promise<AppSettings>>>> {
    let saved: AppSettings = { ...DEFAULT_SETTINGS, quietHoursEnabled: true };
    const setSettings = vi.fn(async (partial: Partial<AppSettings>) => {
      saved = { ...saved, ...partial };
      return saved;
    });
    await loadSettingsRenderer(setSettings, { getSettings: async () => saved, ...options });
    return setSettings;
  }

  it("saves a time typed digit by digit once, when Tab leaves the field", async () => {
    const setSettings = await loadQuietHours();
    const start = getTimeInput("quiet-hours-start");
    const end = getTimeInput("quiet-hours-end");
    start.focus();

    type2300(start);
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings).not.toHaveBeenCalled();
    expect(getTimeInput("quiet-hours-start")).toBe(start);
    expect(document.activeElement).toBe(start);

    end.focus();
    await vi.waitFor(() =>
      expect(document.getElementById("quiet-start-save-indicator")?.textContent).toBe("Saved"),
    );
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ quietHoursStart: "23:00" });
    expect(getTimeInput("quiet-hours-start")).toBe(start);
    expect(document.activeElement).toBe(end);
    expect([start.value, end.value]).toEqual(["23:00", DEFAULT_SETTINGS.quietHoursEnd]);
  });

  it.each(finishers)("commits a typed time once on %s and keeps the input", async (finisher) => {
    const setSettings = await loadQuietHours();
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    type2300(start);

    finishEdit[finisher](start);
    // Leaving the field afterwards finds nothing new, even while that save is in flight.
    start.blur();
    await vi.advanceTimersByTimeAsync(0);

    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ quietHoursStart: "23:00" });
    expect(getTimeInput("quiet-hours-start")).toBe(start);
    expect(start.value).toBe("23:00");
  });

  it.each(finishers)("reverts a partial time on %s without saving", async (finisher) => {
    const setSettings = await loadQuietHours();
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    pressKey(start, "Backspace", "");
    expect(start.value).toBe("");

    finishEdit[finisher](start);
    await vi.advanceTimersByTimeAsync(0);

    expect(start.value).toBe(DEFAULT_SETTINGS.quietHoursStart);
    expect(setSettings).not.toHaveBeenCalled();
  });

  it("sends nothing when the typed time ends where it started", async () => {
    const setSettings = await loadQuietHours();
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    pressKey(start, "2", "02:00");
    pressKey(start, "2", DEFAULT_SETTINGS.quietHoursStart);
    start.blur();
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings).not.toHaveBeenCalled();
  });

  it("saves a picker choice as soon as the picker reports it", async () => {
    const setSettings = await loadQuietHours();
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    // The open picker previews every step with `input` and sends one `change` when it closes.
    for (const preview of ["23:00", "23:30"]) {
      start.value = preview;
      start.dispatchEvent(new Event("input"));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings).not.toHaveBeenCalled();
    start.dispatchEvent(new Event("change"));
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ quietHoursStart: "23:30" });
    expect(document.activeElement).toBe(start);
  });

  it("shows a time that main stored differently in the same input", async () => {
    const setSettings = await loadQuietHours();
    setSettings.mockResolvedValueOnce({
      ...DEFAULT_SETTINGS,
      quietHoursEnabled: true,
      quietHoursStart: "22:45",
    });
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    type2300(start);
    pressKey(start, "Enter");
    await vi.advanceTimersByTimeAsync(0);
    expect(getTimeInput("quiet-hours-start")).toBe(start);
    expect(document.activeElement).toBe(start);
    expect(start.value).toBe("22:45");
  });

  it("keeps the field being typed in when the first save and its echo arrive", async () => {
    let push: (settings: AppSettings) => void = () => undefined;
    const setSettings = await loadQuietHours({
      onChanged: (callback) => {
        push = callback;
        return () => undefined;
      },
    });
    const firstSave = Promise.withResolvers<AppSettings>();
    setSettings.mockReturnValueOnce(firstSave.promise);
    const afterFirst = { ...DEFAULT_SETTINGS, quietHoursEnabled: true, quietHoursStart: "23:00" };
    const start = getTimeInput("quiet-hours-start");
    const end = getTimeInput("quiet-hours-end");
    start.focus();
    type2300(start);
    end.focus();
    pressKey(end, "8", "08:00");

    firstSave.resolve(afterFirst);
    await vi.advanceTimersByTimeAsync(0);
    // Electron can deliver the SETTINGS_CHANGED echo after the reply to the save itself.
    push(afterFirst);

    expect(getTimeInput("quiet-hours-end")).toBe(end);
    expect(document.activeElement).toBe(end);
    expect(end.value).toBe("08:00");
    expect(document.getElementById("quiet-start-save-indicator")?.textContent).toBe("Saved");
    end.blur();
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings.mock.calls).toEqual([
      [{ quietHoursStart: "23:00" }],
      [{ quietHoursEnd: "08:00" }],
    ]);
  });

  it("saves a time queued behind another without rebuilding the page", async () => {
    const setSettings = await loadQuietHours();
    const firstSave = Promise.withResolvers<AppSettings>();
    setSettings.mockReturnValueOnce(firstSave.promise);
    const start = getTimeInput("quiet-hours-start");
    const end = getTimeInput("quiet-hours-end");
    start.focus();
    type2300(start);
    end.focus();
    pressKey(end, "8", "08:00");
    pressKey(end, "Enter");
    expect(setSettings).toHaveBeenCalledOnce();

    firstSave.resolve({ ...DEFAULT_SETTINGS, quietHoursEnabled: true, quietHoursStart: "23:00" });
    await vi.waitFor(() =>
      expect(document.getElementById("quiet-end-save-indicator")?.textContent).toBe("Saved"),
    );
    expect(setSettings).toHaveBeenLastCalledWith({ quietHoursEnd: "08:00" });
    expect([getTimeInput("quiet-hours-start"), getTimeInput("quiet-hours-end")]).toEqual([
      start,
      end,
    ]);
    expect(document.activeElement).toBe(end);
  });

  it("keeps showing a queued time while a structural save rebuilds the page", async () => {
    const setSettings = await loadQuietHours();
    const structural = Promise.withResolvers<AppSettings>();
    const queued = Promise.withResolvers<AppSettings>();
    setSettings.mockReturnValueOnce(structural.promise).mockReturnValueOnce(queued.promise);
    const select = getOpenBeforeSelect();
    select.value = "2";
    select.dispatchEvent(new Event("change"));
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    type2300(start);
    start.blur();

    const afterFirst = { ...DEFAULT_SETTINGS, quietHoursEnabled: true, openBeforeMinutes: 2 };
    structural.resolve(afterFirst);
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2));
    const rebuilt = getTimeInput("quiet-hours-start");
    expect(rebuilt).not.toBe(start);
    expect(rebuilt.value).toBe("23:00");
    queued.resolve({ ...afterFirst, quietHoursStart: "23:00" });
    await vi.advanceTimersByTimeAsync(0);
    expect(getTimeInput("quiet-hours-start")).toBe(rebuilt);
    expect(rebuilt.value).toBe("23:00");
  });

  it("does not let an older visibility refresh replace a field being typed in", async () => {
    const stale = Promise.withResolvers<AppSettings>();
    const saved = { ...DEFAULT_SETTINGS, quietHoursEnabled: true };
    const setSettings = await loadQuietHours({
      getSettings: vi
        .fn<() => Promise<AppSettings>>()
        .mockResolvedValueOnce(saved)
        .mockReturnValueOnce(stale.promise),
    });
    refreshWhenVisible();
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    pressKey(start, "2", "02:00");
    stale.resolve(saved);
    await vi.advanceTimersByTimeAsync(0);
    expect(getTimeInput("quiet-hours-start")).toBe(start);
    pressKey(start, "3", "23:00");
    start.blur();
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ quietHoursStart: "23:00" });
  });

  it("drops half-typed digits when the page is rebuilt under them", async () => {
    let push: (settings: AppSettings) => void = () => undefined;
    const setSettings = await loadQuietHours({
      onChanged: (callback) => {
        push = callback;
        return () => undefined;
      },
    });
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    pressKey(start, "2", "02:00");
    push({ ...DEFAULT_SETTINGS, quietHoursEnabled: true, launchAtLogin: true });
    // Chromium blurs a focused input when the page is replaced; jsdom does not.
    start.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(0);
    expect(setSettings).not.toHaveBeenCalled();
    expect(getTimeInput("quiet-hours-start").value).toBe(DEFAULT_SETTINGS.quietHoursStart);
  });

  it("returns to the saved time when a typed time cannot be stored", async () => {
    const setSettings = await loadQuietHours();
    setSettings.mockRejectedValueOnce(new Error("disk full"));
    const start = getTimeInput("quiet-hours-start");
    start.focus();
    type2300(start);
    start.blur();
    await vi.waitFor(() =>
      expect(document.querySelector(".settings-error")?.textContent).toBe("disk full"),
    );
    expect(getTimeInput("quiet-hours-start").value).toBe(DEFAULT_SETTINGS.quietHoursStart);
    expect(setSettings).toHaveBeenCalledOnce();
  });

  it("disables quiet-hours times when quiet hours is off", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings);
    expect((document.getElementById("quiet-hours-start") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("quiet-hours-end") as HTMLInputElement).disabled).toBe(true);
  });

  it("shows reconnect when calendar permission is denied", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, {
      getUiState: vi.fn().mockResolvedValue({
        permission: "denied",
        phase: "error",
        lastError: "Permission denied",
        accountEmail: null,
        events: null,
        offline: false,
        oauthConfigured: true,
      }),
    });
    const btn = document.getElementById("calendar-connect-btn");
    expect(btn?.textContent).toMatch(/Reconnect/);
    expect(document.querySelector(".settings-error")?.textContent).toContain("Permission denied");
  });

  it("disables Connect when OAuth is not configured", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, {
      getUiState: vi.fn().mockResolvedValue({
        permission: "not-determined",
        phase: "disconnected",
        lastError: null,
        accountEmail: null,
        events: null,
        offline: false,
        oauthConfigured: false,
      }),
    });
    const btn = document.getElementById("calendar-connect-btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("coalesces concurrent saves while one is in flight", async () => {
    let release!: (v: AppSettings) => void;
    const first = new Promise<AppSettings>((resolve) => {
      release = resolve;
    });
    const setSettings = vi
      .fn<(partial: Partial<AppSettings>) => Promise<AppSettings>>()
      .mockImplementationOnce(() => first)
      .mockImplementation(async (p: Partial<AppSettings>) => ({
        ...DEFAULT_SETTINGS,
        ...p,
      }));
    await loadSettingsRenderer(setSettings);

    const openBefore = getOpenBeforeSelect();
    openBefore.value = "2";
    openBefore.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1));

    const toggle = getLaunchAtLoginToggle();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));

    release({ ...DEFAULT_SETTINGS, openBeforeMinutes: 2 });
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2));
    expect(setSettings).toHaveBeenLastCalledWith({ launchAtLogin: true });
  });

  it.each(["active", "merged"] as const)(
    "settles all queued callers and recovers when the %s save fails",
    async (failedSave) => {
      const first = Promise.withResolvers<AppSettings>();
      const merged = Promise.withResolvers<AppSettings>();
      const setSettings = vi
        .fn<(partial: Partial<AppSettings>) => Promise<AppSettings>>()
        .mockReturnValueOnce(first.promise)
        .mockImplementationOnce((partial) =>
          failedSave === "merged"
            ? merged.promise
            : Promise.resolve({ ...DEFAULT_SETTINGS, ...partial }),
        )
        .mockImplementation(async (partial) => ({
          ...DEFAULT_SETTINGS,
          openBeforeMinutes: 2,
          ...partial,
        }));
      await loadSettingsRenderer(setSettings);
      const select = getOpenBeforeSelect();
      select.value = "2";
      select.dispatchEvent(new Event("change"));
      const queued = [getLaunchAtLoginToggle(), getToggle("show-completed-meetings-toggle")];
      for (const toggle of queued) {
        toggle.checked = true;
        toggle.dispatchEvent(new Event("change"));
      }
      expect(setSettings).toHaveBeenCalledTimes(1);
      const pending: Array<{ readonly toggle: HTMLInputElement; readonly previous: boolean }> = [];
      if (failedSave === "merged") {
        first.resolve({ ...DEFAULT_SETTINGS, openBeforeMinutes: 2 });
        await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2));
        expect(setSettings).toHaveBeenLastCalledWith({
          launchAtLogin: true,
          showCompletedTodayMeetings: true,
        });
        for (const id of ["show-tomorrow-toggle", "native-notif-toggle"]) {
          const toggle = getToggle(id);
          const previous = toggle.checked;
          pending.push({ toggle, previous });
          toggle.checked = !previous;
          toggle.dispatchEvent(new Event("change"));
        }
        expect(setSettings).toHaveBeenCalledTimes(2);
        merged.reject(new Error("merged persistence failed"));
      } else {
        first.reject(new Error("active persistence failed"));
      }
      await vi.waitFor(() => {
        for (const toggle of queued) expect(toggle.checked).toBe(false);
        for (const { toggle, previous } of pending) expect(toggle.checked).toBe(previous);
        expect(document.querySelector(".settings-error")?.textContent).toContain(
          `${failedSave} persistence failed`,
        );
      });
      expect(getLaunchAtLoginToggle().checked).toBe(false);
      expect(getToggle("show-completed-meetings-toggle").checked).toBe(false);
      expect(getOpenBeforeSelect().value).toBe(
        String(failedSave === "merged" ? 2 : DEFAULT_SETTINGS.openBeforeMinutes),
      );
      expect(document.querySelector(".save-indicator.visible")).toBeNull();
      expect(document.getElementById("settings-main")?.hasAttribute("aria-busy")).toBe(false);
      const callsBeforeRecovery = setSettings.mock.calls.length;
      const recoveryToggle = getLaunchAtLoginToggle();
      recoveryToggle.checked = true;
      recoveryToggle.dispatchEvent(new Event("change"));
      await vi.waitFor(() => {
        expect(setSettings).toHaveBeenCalledTimes(callsBeforeRecovery + 1);
        expect(document.getElementById("launch-save-indicator")?.textContent).toBe("Saved");
      });
      expect(setSettings).toHaveBeenLastCalledWith({ launchAtLogin: true });
      expect(recoveryToggle.checked).toBe(true);
    },
  );

  it("uses defaults when calendar getUiState throws on init", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, {
      getUiState: vi.fn().mockRejectedValue(new Error("no ui")),
    });
    expect(document.getElementById("calendar-connect-btn")).toBeTruthy();
  });

  it("soft-refreshes from main when document becomes visible again", async () => {
    let launchAtLogin = false;
    const getSettings = vi.fn(async () => ({ ...DEFAULT_SETTINGS, launchAtLogin }));
    const getUiState = vi.fn().mockResolvedValue({
      permission: "granted",
      phase: "ready",
      lastError: null,
      accountEmail: "a@example.com",
      events: [],
      offline: false,
      oauthConfigured: true,
    });
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, { getSettings, getUiState });
    expect(getSettings).toHaveBeenCalled();
    const callsAfterInit = getSettings.mock.calls.length;

    launchAtLogin = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));

    await vi.waitFor(() => expect(getSettings.mock.calls.length).toBeGreaterThan(callsAfterInit));
    await vi.waitFor(() => {
      const toggle = document.getElementById("launch-at-login-toggle");
      expect(toggle).toBeInstanceOf(HTMLInputElement);
      expect((toggle as HTMLInputElement).checked).toBe(true);
    });
  });

  it("keeps a newer completed save when a visibility settings GET finishes late", async () => {
    const staleSettings = Promise.withResolvers<AppSettings>();
    const getSettings = vi
      .fn<() => Promise<AppSettings>>()
      .mockResolvedValueOnce({ ...DEFAULT_SETTINGS })
      .mockReturnValueOnce(staleSettings.promise);
    const getUiState = vi.fn(async () => defaultCalendarUiState());
    const setSettings = vi.fn(async (partial: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...partial,
    }));
    await loadSettingsRenderer(setSettings, { getSettings, getUiState });
    refreshWhenVisible();
    expect(getSettings).toHaveBeenCalledTimes(2);
    const select = getOpenBeforeSelect();
    select.value = "2";
    select.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(getOpenBeforeSelect().value).toBe("2");
      expect(document.getElementById("save-indicator")?.textContent).toBe("Saved");
      expect(document.getElementById("settings-main")?.hasAttribute("aria-busy")).toBe(false);
    });
    const committedSelect = getOpenBeforeSelect();
    staleSettings.resolve({ ...DEFAULT_SETTINGS });
    await vi.advanceTimersByTimeAsync(0);
    expect(getOpenBeforeSelect()).toBe(committedSelect);
    expect(getOpenBeforeSelect().value).toBe("2");
    expect(document.getElementById("save-indicator")?.textContent).toBe("Saved");
    expect(getUiState).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer completed save when a visibility account GET finishes late", async () => {
    const staleAccount = Promise.withResolvers<CalendarUiState>();
    const getUiState = vi
      .fn<() => Promise<CalendarUiState>>()
      .mockResolvedValueOnce({ ...defaultCalendarUiState(), oauthConfigured: true })
      .mockReturnValueOnce(staleAccount.promise);
    const setSettings = vi.fn(async (partial: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...partial,
    }));
    await loadSettingsRenderer(setSettings, { getUiState });
    refreshWhenVisible();
    await vi.waitFor(() => expect(getUiState).toHaveBeenCalledTimes(2));
    const toggle = getLaunchAtLoginToggle();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(document.getElementById("launch-save-indicator")?.textContent).toBe("Saved");
      expect(document.getElementById("settings-main")?.hasAttribute("aria-busy")).toBe(false);
    });
    staleAccount.resolve({
      ...defaultCalendarUiState(),
      permission: "granted",
      accountEmail: "stale@example.com",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(getLaunchAtLoginToggle()).toBe(toggle);
    expect(toggle.checked).toBe(true);
    expect(document.getElementById("launch-save-indicator")?.textContent).toBe("Saved");
    expect(document.getElementById("calendar-connect-btn")).toBeInstanceOf(HTMLButtonElement);
    expect(document.body.textContent).not.toContain("stale@example.com");
  });

  it("retains committed rollback settings while a visibility account GET is pending", async () => {
    const staleAccount = Promise.withResolvers<CalendarUiState>();
    const getSettings = vi
      .fn<() => Promise<AppSettings>>()
      .mockResolvedValueOnce({ ...DEFAULT_SETTINGS })
      .mockResolvedValueOnce({ ...DEFAULT_SETTINGS, launchAtLogin: true });
    const getUiState = vi
      .fn<() => Promise<CalendarUiState>>()
      .mockResolvedValueOnce(defaultCalendarUiState())
      .mockReturnValueOnce(staleAccount.promise);
    const setSettings = vi.fn().mockRejectedValue(new Error("persistence failed"));
    await loadSettingsRenderer(setSettings, { getSettings, getUiState });
    refreshWhenVisible();
    await vi.waitFor(() => expect(getUiState).toHaveBeenCalledTimes(2));
    const toggle = getLaunchAtLoginToggle();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() =>
      expect(document.querySelector(".settings-error")?.textContent).toBe("persistence failed"),
    );
    expect(getLaunchAtLoginToggle().checked).toBe(false);
    expect(toggle.checked).toBe(false);
    staleAccount.resolve(defaultCalendarUiState());
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".settings-error")?.textContent).toBe("persistence failed");
    expect(getLaunchAtLoginToggle().checked).toBe(false);
  });

  it.each(["resolve", "reject"] as const)(
    "keeps settings pushes when an older visibility account GET later %ss",
    async (completion) => {
      const staleAccount = Promise.withResolvers<CalendarUiState>();
      const subscribed = Promise.withResolvers<(settings: AppSettings) => void>();
      const getUiState = vi
        .fn<() => Promise<CalendarUiState>>()
        .mockResolvedValueOnce(defaultCalendarUiState())
        .mockReturnValueOnce(staleAccount.promise);
      await loadSettingsRenderer(vi.fn(), {
        getUiState,
        onChanged: (callback) => {
          subscribed.resolve(callback);
          return () => undefined;
        },
      });
      refreshWhenVisible();
      await vi.waitFor(() => expect(getUiState).toHaveBeenCalledTimes(2));
      const push = await subscribed.promise;
      push({ ...DEFAULT_SETTINGS, launchAtLogin: true });
      const pushedToggle = getLaunchAtLoginToggle();
      if (completion === "resolve") {
        staleAccount.resolve({
          ...defaultCalendarUiState(),
          permission: "granted",
          accountEmail: "stale@example.com",
        });
      } else {
        staleAccount.reject(new Error("late account failure"));
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(getLaunchAtLoginToggle()).toBe(pushedToggle);
      expect(pushedToggle.checked).toBe(true);
      expect(document.body.textContent).not.toContain("stale@example.com");
    },
  );

  it.each(["busy", "completed"] as const)(
    "keeps newer account work when an older visibility account GET finishes while %s",
    async (accountWork) => {
      const staleAccount = Promise.withResolvers<CalendarUiState>();
      const permission = Promise.withResolvers<"granted">();
      const currentAccount: CalendarUiState = {
        ...defaultCalendarUiState(),
        permission: "granted",
        accountEmail: "current@example.com",
      };
      const getUiState = vi
        .fn<() => Promise<CalendarUiState>>()
        .mockResolvedValueOnce({ ...defaultCalendarUiState(), oauthConfigured: true })
        .mockReturnValueOnce(staleAccount.promise)
        .mockResolvedValueOnce(currentAccount);
      await loadSettingsRenderer(vi.fn(), {
        getUiState,
        requestPermission: () => permission.promise,
      });
      refreshWhenVisible();
      await vi.waitFor(() => expect(getUiState).toHaveBeenCalledTimes(2));
      const connect = document.getElementById("calendar-connect-btn");
      if (!(connect instanceof HTMLButtonElement)) throw new Error("Missing Connect button");
      connect.click();
      if (accountWork === "completed") {
        permission.resolve("granted");
        await vi.waitFor(() => expect(document.body.textContent).toContain("current@example.com"));
      }
      const currentButton = document.querySelector("#calendar-account-group button");
      staleAccount.resolve({
        ...defaultCalendarUiState(),
        permission: "granted",
        accountEmail: "stale@example.com",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector("#calendar-account-group button")).toBe(currentButton);
      expect(document.body.textContent).not.toContain("stale@example.com");
      if (accountWork === "busy") {
        expect(currentButton?.hasAttribute("disabled")).toBe(true);
        permission.resolve("granted");
        await vi.waitFor(() => expect(document.body.textContent).toContain("current@example.com"));
      }
    },
  );

  it("re-renders when settings.onChanged fires while idle", async () => {
    let push: ((s: AppSettings) => void) | null = null;
    const onChanged = vi.fn((cb: (s: AppSettings) => void) => {
      push = cb;
      return () => undefined;
    });
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings, { onChanged });
    expect(onChanged).toHaveBeenCalled();
    push?.({ ...DEFAULT_SETTINGS, showTomorrowMeetings: false });
    await vi.waitFor(() => {
      const toggle = document.getElementById("show-tomorrow-toggle");
      expect(toggle).toBeInstanceOf(HTMLInputElement);
      expect((toggle as HTMLInputElement).checked).toBe(false);
    });
  });

  it("disables dependent joining controls when auto-open is off", async () => {
    vi.resetModules();
    document.body.innerHTML = '<div id="app"></div>';
    vi.stubGlobal("api", {
      settings: {
        get: vi.fn().mockResolvedValue({ ...DEFAULT_SETTINGS, autoOpenEnabled: false }),
        set: vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
          ...DEFAULT_SETTINGS,
          autoOpenEnabled: false,
          ...p,
        })),
        onChanged: vi.fn(() => () => undefined),
      },
      calendar: {
        getUiState: vi.fn().mockResolvedValue({
          permission: "not-determined",
          phase: "disconnected",
          lastError: null,
          accountEmail: null,
          events: null,
          offline: false,
          oauthConfigured: true,
        }),
      },
    });
    await import("../../src/renderer/settings/index.js");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    await vi.waitFor(() => {
      expect(document.getElementById("open-before-select")).toBeInstanceOf(HTMLSelectElement);
    });
    expect((document.getElementById("open-before-select") as HTMLSelectElement).disabled).toBe(
      true,
    );
    expect((document.getElementById("window-alert-toggle") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((document.getElementById("alert-lead-select") as HTMLSelectElement).disabled).toBe(true);
  });

  it("reverts toggle when save throws", async () => {
    const setSettings = vi.fn().mockRejectedValue(new Error("fail"));
    await loadSettingsRenderer(setSettings);
    const toggle = getLaunchAtLoginToggle();
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
    await vi.waitFor(() => expect(toggle.checked).toBe(false));
  });

  it("saves show-tomorrow toggle", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings);
    const el = document.getElementById("show-tomorrow-toggle");
    expect(el).toBeInstanceOf(HTMLInputElement);
    if (el instanceof HTMLInputElement) {
      el.checked = !el.checked;
      el.dispatchEvent(new Event("change"));
    }
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
    expect(setSettings.mock.calls.some((c) => "showTomorrowMeetings" in (c[0] ?? {}))).toBe(true);
  });

  it("renders completed-meetings toggle off by default and saves true on change", async () => {
    const setSettings = vi.fn().mockImplementation(async (p: Partial<AppSettings>) => ({
      ...DEFAULT_SETTINGS,
      ...p,
    }));
    await loadSettingsRenderer(setSettings);
    const el = document.getElementById("show-completed-meetings-toggle");
    expect(el).toBeInstanceOf(HTMLInputElement);
    if (!(el instanceof HTMLInputElement)) throw new Error("missing toggle");
    expect(el.checked).toBe(false);

    el.checked = true;
    el.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
    expect(setSettings).toHaveBeenCalledWith({ showCompletedTodayMeetings: true });
    await vi.waitFor(() => {
      expect(document.getElementById("completed-save-indicator")?.textContent).toContain("Saved");
    });
    // Native checkbox remains the source of truth (no hybrid role=switch).
    expect(el.checked).toBe(true);
  });

  it("reverts completed-meetings toggle when save rejects", async () => {
    const setSettings = vi.fn().mockRejectedValue(new Error("fail"));
    await loadSettingsRenderer(setSettings);
    const el = document.getElementById("show-completed-meetings-toggle");
    expect(el).toBeInstanceOf(HTMLInputElement);
    if (!(el instanceof HTMLInputElement)) throw new Error("missing toggle");
    el.checked = true;
    el.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
    await vi.waitFor(() => expect(el.checked).toBe(false));
  });

  it("reverts completed-meetings toggle when response does not preserve requested value", async () => {
    const setSettings = vi.fn().mockResolvedValue({
      ...DEFAULT_SETTINGS,
      showCompletedTodayMeetings: false,
    });
    await loadSettingsRenderer(setSettings);
    const el = document.getElementById("show-completed-meetings-toggle");
    expect(el).toBeInstanceOf(HTMLInputElement);
    if (!(el instanceof HTMLInputElement)) throw new Error("missing toggle");
    el.checked = true;
    el.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
    await vi.waitFor(() => expect(el.checked).toBe(false));
  });

  it("saves auto-open and window-alert toggles after reload", async () => {
    const idToKey: Record<string, keyof AppSettings> = {
      "auto-open-toggle": "autoOpenEnabled",
      "window-alert-toggle": "windowAlert",
      "native-notif-toggle": "nativeNotifications",
      "quiet-hours-toggle": "quietHoursEnabled",
    };
    for (const [id, key] of Object.entries(idToKey)) {
      const setSettings = vi.fn().mockImplementation(async (partial: Partial<AppSettings>) => ({
        ...DEFAULT_SETTINGS,
        ...partial,
      }));
      await loadSettingsRenderer(setSettings);
      const el = document.getElementById(id);
      expect(el).toBeInstanceOf(HTMLInputElement);
      const input = el as HTMLInputElement;
      input.checked = !input.checked;
      input.dispatchEvent(new Event("change"));
      await vi.waitFor(() => expect(setSettings).toHaveBeenCalled());
      expect(setSettings.mock.calls.some((c) => key in (c[0] ?? {}))).toBe(true);
      vi.resetModules();
      document.body.innerHTML = '<div id="app"></div>';
    }
  });

  it("keeps 'Saved' on screen for 1.5 seconds after the later of two saves", async () => {
    await loadSettingsRenderer(async (partial) => ({ ...DEFAULT_SETTINGS, ...partial }));
    const toggle = getLaunchAtLoginToggle();
    const indicator = document.getElementById("launch-save-indicator");
    const save = async (checked: boolean): Promise<void> => {
      toggle.checked = checked;
      toggle.dispatchEvent(new Event("change"));
      await vi.advanceTimersByTimeAsync(0);
    };

    await save(true);
    await vi.advanceTimersByTimeAsync(1000);
    await save(false);
    // 2,499 ms after the first save, but only 1,499 ms after the second.
    await vi.advanceTimersByTimeAsync(1499);
    expect(indicator?.textContent).toBe("Saved");
    expect(indicator?.classList.contains("visible")).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(indicator?.textContent).toBe("");
    expect(indicator?.classList.contains("visible")).toBe(false);
  });

  it.each(["abc", "-1", "11"])(
    "does not save '%s' as the minutes before a meeting",
    async (value) => {
      const setSettings = vi.fn(async (partial: Partial<AppSettings>) => ({
        ...DEFAULT_SETTINGS,
        ...partial,
      }));
      await loadSettingsRenderer(setSettings);
      const select = getOpenBeforeSelect();
      const choose = (minutes: string): void => {
        select.value = minutes;
        select.dispatchEvent(new Event("change"));
      };

      select.add(new Option(value, value));
      choose(value);
      expect(select.value).toBe(value);
      expect(setSettings).not.toHaveBeenCalled();

      choose("10");
      expect(setSettings).toHaveBeenCalledExactlyOnceWith({ openBeforeMinutes: 10 });
    },
  );
});
