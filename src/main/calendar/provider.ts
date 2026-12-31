import type { CalendarPermission, CalendarResult } from "../../domain/entities/calendar-result.js";
import type { CalendarRefreshReason } from "../../domain/entities/calendar-publication.js";

/** Stable provider ids used by the factory and (later) settings. */
export type CalendarProviderId =
  "darwin-eventkit" | "google-calendar" | "microsoft-graph" | "fixture" | "stub-unsupported";

/**
 * Platform calendar backend. Facades/use cases go through CalendarPort;
 * providers must not be imported by scheduler/IPC/tray directly.
 */
export interface CalendarProvider {
  readonly id: CalendarProviderId;
  /** Fetch events; `signal` cancels transport (Swift helper / Google HTTP). */
  getEvents(signal: AbortSignal, reason?: CalendarRefreshReason): Promise<CalendarResult>;
  getPermissionStatus(): Promise<CalendarPermission>;
  requestPermission(): Promise<CalendarPermission>;
  /** Optional change watch (EventKit sidecar). No-op providers omit this. */
  startWatch?(onChange: () => void): void;
  stopWatch?(): void;
  /**
   * Sign out and delete what was stored. Signed out even when it rejects, which it does with a
   * short message for the user when something could not be deleted.
   */
  disconnect?(): Promise<void>;
  /** Background prep (Swift compile, token soft-refresh). */
  warmup?(): Promise<void>;
  /** Connected account label (e.g. Google email); null when unknown. */
  getAccountLabel?(): Promise<string | null>;
  /** Whether OAuth/client is configured (Windows Connect CTA). */
  isOAuthConfigured?(): boolean;
  /** True while an OAuth flow is in progress. */
  isOAuthInFlight?(): boolean;
  /** Recover a failed EventKit watch sidecar after resume. */
  reviveWatch?(): void;
}
