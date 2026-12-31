import { describe, test, vi } from "vitest";
import type { CalendarUiState } from "../../src/domain/entities/calendar-ui-state.js";
import type { MenuCallbacks } from "../../src/main/menu/meeting-menu.js";
import { asTestEventId, asTestIsoUtc, createMockEvent, isoFromNow } from "../helpers/test-utils.js";
import { benchRun } from "./bench-run.js";

/**
 * Cost of the template behind the tray menu. `Menu.buildFromTemplate` and the install need a
 * packaged host and are timed by the perf:tray harness.
 */
vi.mock("electron", () => ({ app: {}, clipboard: {}, shell: {} }));

const { buildCalendarTrayMenuTemplate } = await import("../../src/main/menu/meeting-menu.js");

const noop = (): void => undefined;
const callbacks: MenuCallbacks = {
  onAbout: noop,
  onOpenSettings: noop,
  onJoinMeeting: noop,
  onForcePoll: noop,
  onCheckForUpdates: noop,
};

function readyState(eventCount: number): CalendarUiState {
  return {
    permission: "granted",
    phase: "ready",
    lastError: null,
    accountEmail: null,
    events: Array.from({ length: eventCount }, (_, index) =>
      createMockEvent({
        id: asTestEventId(`tray-event-${index}`),
        title: `Tray Meeting ${index}`,
        startDate: asTestIsoUtc(isoFromNow(1 + index)),
        endDate: asTestIsoUtc(isoFromNow(31 + index)),
      }),
    ),
    offline: false,
    oauthConfigured: true,
    darwinPartialRefreshDiagnostics: null,
    cacheAgeMs: null,
  };
}

const envMeta = {
  platform: process.platform,
  arch: process.arch,
  node: process.version,
};

describe("tray menu template materialization", () => {
  // eslint-disable-next-line no-console
  console.log("[bench:tray-menu] meta", JSON.stringify(envMeta));

  test.for([20, 200, 1000])("template/%i-events", async (n, { bench }) => {
    const state = readyState(n);
    await bench(`template/${n}-events`, () => {
      buildCalendarTrayMenuTemplate(state, true, callbacks);
    }).run(benchRun({ warmupIterations: 5, iterations: 30 }));
  });
});
