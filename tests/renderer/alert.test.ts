import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asTestEventId, asTestIsoUtc } from "../helpers/test-utils.js";

afterEach(() => {
  window.dispatchEvent(new Event("unload"));
});

/**
 * Tests for alert/index.ts
 *
 * Its functions are module-private, so every test loads a fresh copy of the real module with
 * `loadAlertModule` and drives the callback it registered on window.api.alert.onShowAlert.
 */

type AlertCallback = (data: import("../../src/shared/alert.js").AlertPayload) => void;

interface AlertHarness {
  callback: AlertCallback;
  onShowAlertMock: ReturnType<typeof vi.fn>;
  joinMeeting: ReturnType<typeof vi.fn>;
  notifyDismissed: ReturnType<typeof vi.fn>;
}

interface TrackedListener {
  type: string;
  listener: EventListenerOrEventListenerObject;
}
const trackedDocListeners: TrackedListener[] = [];
let originalDocAddEventListener: typeof document.addEventListener | null = null;

function installListenerTracker(): void {
  if (originalDocAddEventListener) return;
  originalDocAddEventListener = document.addEventListener.bind(document);
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    trackedDocListeners.push({ type, listener });
    return originalDocAddEventListener!(type, listener, options);
  }) as typeof document.addEventListener;
}

function clearTrackedDocListeners(): void {
  for (const { type, listener } of trackedDocListeners) {
    document.removeEventListener(type, listener);
  }
  trackedDocListeners.length = 0;
}

async function loadAlertModule(): Promise<AlertHarness> {
  clearTrackedDocListeners();
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  installListenerTracker();

  const onShowAlertMock = vi.fn<(cb: AlertCallback) => () => void>(() => vi.fn());
  const joinMeeting = vi.fn().mockResolvedValue({ ok: true, value: undefined });
  const notifyDismissed = vi.fn();
  vi.stubGlobal("api", {
    alert: { onShowAlert: onShowAlertMock, notifyDismissed },
    app: { joinMeeting },
  });

  await import("../../src/renderer/alert/index.js");

  document.dispatchEvent(new Event("DOMContentLoaded"));

  const firstCall = onShowAlertMock.mock.calls[0];
  if (!firstCall || typeof firstCall[0] !== "function") {
    throw new Error("alert module did not register onShowAlert callback");
  }
  return { callback: firstCall[0], onShowAlertMock, joinMeeting, notifyDismissed };
}

function makeAlertPayload(
  overrides: Partial<import("../../src/shared/alert.js").AlertPayload> = {},
): import("../../src/shared/alert.js").AlertPayload {
  const base = {
    id: asTestEventId("evt-1"),
    title: "Standup",
    startDate: asTestIsoUtc("2026-03-27T10:00:00.000Z"),
    endDate: asTestIsoUtc("2026-03-27T10:30:00.000Z"),
    hasMeetUrl: true,
    calendarName: "Work",
    isAllDay: false,
    description: "Daily sync",
  };
  return { ...base, ...overrides };
}

describe("alert: Escape key dismiss handler registration", () => {
  let closeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
  });

  afterEach(() => {
    closeSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("Escape key triggers the origin-bound dismissal rather than anonymous window.close()", async () => {
    const { callback, notifyDismissed } = await loadAlertModule();

    // Render a card so dismissAlert takes the animation path.
    callback(makeAlertPayload());
    expect(document.querySelector(".alert-card")).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    // dismissAlert sets a 300ms fallback timer; advance jsdom timers.
    vi.useFakeTimers();
    // Re-dispatch: previous Escape already started fallback before we faked timers,
    // so simulate by directly firing animationend on the card to close.
    const card = document.querySelector(".alert-card");
    card?.dispatchEvent(new Event("animationend"));
    vi.useRealTimers();

    expect(notifyDismissed).toHaveBeenCalledExactlyOnceWith("evt-1");
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("non-Escape keys do NOT trigger window.close()", async () => {
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));

    expect(closeSpy).not.toHaveBeenCalled();
    expect(notifyDismissed).not.toHaveBeenCalled();
  });

  it("data-action='dismiss' click notifies its origin without anonymous window.close()", async () => {
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());

    const btn = document.querySelector<HTMLButtonElement>('[data-action="dismiss"]');
    expect(btn).not.toBeNull();
    btn?.click();

    const card = document.querySelector(".alert-card");
    card?.dispatchEvent(new Event("animationend"));

    expect(notifyDismissed).toHaveBeenCalledExactlyOnceWith("evt-1");
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("ignores a click on the card outside its buttons", async () => {
    const { callback, joinMeeting, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());

    document.querySelector<HTMLElement>(".alert-title")!.click();
    expect(joinMeeting).not.toHaveBeenCalled();
    expect(notifyDismissed).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>('[data-action="dismiss"]')!.click();
    expect(notifyDismissed).toHaveBeenCalledOnce();
  });
});

describe("alert: alert:show IPC push updates DOM correctly", () => {
  beforeEach(() => {
    vi.spyOn(window, "close").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders title and calendar from payload", async () => {
    const { callback } = await loadAlertModule();
    callback(
      makeAlertPayload({
        title: "Sprint Review",
        calendarName: "Engineering",
      }),
    );

    const html = document.getElementById("app")?.innerHTML ?? "";
    expect(html).toContain("Sprint Review");
    expect(html).toContain("Engineering");
    expect(html).toContain("Meeting Starting");
    expect(document.querySelector(".alert-card")).not.toBeNull();
    expect(document.querySelector(".alert-title")).not.toBeNull();
  });

  it.each([
    // The hour cycle and the order of day and month follow the system locale.
    [
      "only the times of a meeting within one day",
      new Date(2026, 5, 15, 10, 0),
      new Date(2026, 5, 15, 10, 30),
      /^\D*10\D00\D* – \D*10\D30\D*$/,
    ],
    [
      "both dates of a meeting that crosses midnight",
      new Date(2026, 5, 15, 23, 30),
      new Date(2026, 5, 16, 0, 45),
      /15.*(23|11)\D30.* – .*16.*\D45/,
    ],
  ])("shows %s", async (_range, start, end, expected) => {
    const { callback } = await loadAlertModule();
    callback(
      makeAlertPayload({
        startDate: asTestIsoUtc(start.toISOString()),
        endDate: asTestIsoUtc(end.toISOString()),
      }),
    );
    const range = document.querySelector(".alert-metadata-row:last-child span:last-child");
    expect(range?.textContent).toMatch(expected);
  });

  it("escapes HTML in user-controlled fields (XSS protection)", async () => {
    const { callback } = await loadAlertModule();
    callback(
      makeAlertPayload({
        title: "<script>alert(1)</script>",
        calendarName: "<img src=x onerror=alert(1)>",
        description: "<b>bold</b>",
      }),
    );

    const html = document.getElementById("app")?.innerHTML ?? "";
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders 'All day' for all-day events", async () => {
    const { callback } = await loadAlertModule();
    callback(makeAlertPayload({ isAllDay: true }));

    const html = document.getElementById("app")?.innerHTML ?? "";
    expect(html).toContain("All day");
  });

  it("omits description block when description is empty/whitespace", async () => {
    const { callback } = await loadAlertModule();
    callback(makeAlertPayload({ description: "   " }));

    expect(document.querySelector(".alert-description-wrapper")).toBeNull();
  });

  it("includes description block when non-empty description provided", async () => {
    const { callback } = await loadAlertModule();
    callback(makeAlertPayload({ description: "Agenda items" }));

    expect(document.querySelector(".alert-description-wrapper")).not.toBeNull();
    expect(document.querySelector(".alert-description")?.textContent).toContain("Agenda items");
  });

  it("renders 'Time unavailable' for malformed ISO dates", async () => {
    const { callback } = await loadAlertModule();
    type AP = import("../../src/shared/alert.js").AlertPayload;
    type Brand<T, B> = T & { readonly __brand?: B };
    const payload = makeAlertPayload({
      startDate: "not-an-iso-date" as Brand<string, "IsoUtc">,
      endDate: "also-bad" as Brand<string, "IsoUtc">,
    } as Partial<AP>);
    callback(payload);

    const html = document.getElementById("app")?.innerHTML ?? "";
    expect(html).toContain("Time unavailable");
  });
});

describe("alert: duplicate uid coalescing (rapid showAlert calls)", () => {
  beforeEach(() => {
    vi.spyOn(window, "close").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("re-rendering with the same uid replaces DOM in place (no duplicate cards)", async () => {
    const { callback } = await loadAlertModule();
    const payload = makeAlertPayload({ title: "Standup" });

    callback(payload);
    callback(payload);
    callback(payload);

    const cards = document.querySelectorAll(".alert-card");
    expect(cards.length).toBe(1);
    expect(document.querySelector(".alert-title")?.textContent).toBe("Standup");
  });

  it("subsequent payload with new uid replaces previous content (single card)", async () => {
    const { callback } = await loadAlertModule();

    callback(makeAlertPayload({ id: asTestEventId("evt-A"), title: "First" }));
    expect(document.querySelector(".alert-title")?.textContent).toBe("First");

    callback(makeAlertPayload({ id: asTestEventId("evt-B"), title: "Second" }));
    const cards = document.querySelectorAll(".alert-card");
    expect(cards.length).toBe(1);
    expect(document.querySelector(".alert-title")?.textContent).toBe("Second");
  });

  it("dismiss in flight: repeated dismiss triggers within same module are coalesced", async () => {
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());

    const btn = document.querySelector<HTMLButtonElement>('[data-action="dismiss"]');
    btn?.click();
    btn?.click();
    btn?.click();

    expect(notifyDismissed).toHaveBeenCalledExactlyOnceWith("evt-1");
  });

  it("resets dismissal on every delivery including the same ID", async () => {
    // Given an already dismissed card in one renderer context.
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    callback(makeAlertPayload({ title: "Replacement" }));
    // When the new presentation is explicitly dismissed.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    // Then each delivery has an independent dismissal.
    expect(notifyDismissed.mock.calls).toEqual([["evt-1"], ["evt-1"]]);
  });

  it("makes a retained old keyboard listener inert after replacement", async () => {
    // Given a retained originating key action.
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());
    const keyListener = trackedDocListeners.find(({ type }) => type === "keydown")?.listener;
    if (keyListener === undefined) throw new Error("Missing keyboard action");
    callback(makeAlertPayload({ title: "Replacement" }));
    // When the old key action is invoked after replacement.
    const event = new KeyboardEvent("keydown", { key: "Escape" });
    if (typeof keyListener === "function") keyListener.call(document, event);
    else keyListener.handleEvent(event);
    // Then it cannot dismiss the replacement.
    expect(notifyDismissed).not.toHaveBeenCalled();
    document.dispatchEvent(event);
    expect(notifyDismissed).toHaveBeenCalledExactlyOnceWith("evt-1");
  });

  it("removes current keyboard and click actions on unload", async () => {
    // Given a current presentation and its captured button.
    const { callback, notifyDismissed } = await loadAlertModule();
    callback(makeAlertPayload());
    const button = document.querySelector<HTMLButtonElement>('[data-action="dismiss"]');
    // When the presentation context unloads.
    window.dispatchEvent(new Event("unload"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    button?.click();
    // Then neither action survives teardown.
    expect(notifyDismissed).not.toHaveBeenCalled();
  });
});
