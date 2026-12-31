import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  getGoogleOAuthClientId,
  isGoogleOAuthConfigured,
} from "../../src/main/calendar/auth/google-client-id.js";

const RUNTIME = "runtime.apps.googleusercontent.com";
const BAKED = "baked.apps.googleusercontent.com";

describe("google-client-id", () => {
  beforeEach(() => {
    delete process.env["GOOGLE_OAUTH_CLIENT_ID"];
  });

  afterEach(() => {
    delete process.env["GOOGLE_OAUTH_CLIENT_ID"];
    vi.unstubAllGlobals();
  });

  it.each([
    ["nothing is set", undefined, undefined, ""],
    ["only the environment is set", `  ${RUNTIME}  `, undefined, RUNTIME],
    ["only the build value is set", undefined, `  ${BAKED}\n`, BAKED],
    ["both are set", RUNTIME, BAKED, RUNTIME],
    ["the environment is blank", "   ", BAKED, BAKED],
    ["both are blank", "   ", "  ", ""],
    ["the build had no client ID", undefined, "", ""],
  ])("resolves the client ID when %s", (_name, runtime, baked, expected) => {
    if (runtime !== undefined) process.env["GOOGLE_OAUTH_CLIENT_ID"] = runtime;
    // The bundler replaces this identifier; unbundled code sees a missing global.
    if (baked !== undefined) vi.stubGlobal("__GOOGLE_OAUTH_CLIENT_ID__", baked);

    expect(getGoogleOAuthClientId()).toBe(expected);
    expect(isGoogleOAuthConfigured()).toBe(expected !== "");
  });
});
