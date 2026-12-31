/**
 * Resolve the Google Desktop OAuth client ID (K28).
 * A runtime GOOGLE_OAUTH_CLIENT_ID wins; packaged builds fall back to the value
 * that rslib.config.ts bakes in. Empty means OAuth unavailable.
 */

/** Replaced by the bundler. Undefined in unbundled code, such as tests. */
declare const __GOOGLE_OAUTH_CLIENT_ID__: string | undefined;

export function getGoogleOAuthClientId(): string {
  const fromEnv = process.env["GOOGLE_OAUTH_CLIENT_ID"]?.trim();
  if (fromEnv) return fromEnv;
  return typeof __GOOGLE_OAUTH_CLIENT_ID__ === "string" ? __GOOGLE_OAUTH_CLIENT_ID__.trim() : "";
}

export function isGoogleOAuthConfigured(): boolean {
  return getGoogleOAuthClientId().length > 0;
}
