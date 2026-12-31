export class ReleaseVerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseVerificationError";
  }
}

const ARCHITECTURES = ["arm64", "x64"];
const FORMATS = ["dmg", "zip"];
export const FORBIDDEN_ENTITLEMENTS = [
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-library-validation",
];
const HELPER_ENTITLEMENT = "com.apple.security.personal-information.calendars";
const DEVELOPER_ID_PATTERN = /^Authority=Developer ID Application:.*$/m;
const HARDENED_RUNTIME_PATTERN = /^CodeDirectory .*\bruntime\b/m;
/** The oldest macOS that Electron itself starts on. */
export const MINIMUM_MACOS_VERSION = "13.0";
/**
 * The same limit for the update feed. electron-updater compares it with
 * os.release(), which is Darwin's version: macOS 13 is Darwin 22.
 */
export const MINIMUM_DARWIN_VERSION = "22.0.0";

function expectedArtifactName(packageInfo, architecture, format) {
  return `${packageInfo.productName}-${packageInfo.version}-${architecture}.${format}`;
}

export function expectedMacosContainers(packageInfo) {
  return ARCHITECTURES.flatMap((architecture) =>
    FORMATS.map((format) => ({
      arch: architecture,
      format,
      name: expectedArtifactName(packageInfo, architecture, format),
    })),
  );
}

/** Files the updater reads next to the containers. Updates install from the ZIPs only. */
export function expectedMacosMetadata(packageInfo) {
  return [
    ...ARCHITECTURES.map(
      (architecture) => `${expectedArtifactName(packageInfo, architecture, "zip")}.blockmap`,
    ),
    "latest-mac.yml",
  ];
}

export function inventoryReleaseArtifacts(entries, packageInfo) {
  const containers = entries.filter((entry) => entry.endsWith(".dmg") || entry.endsWith(".zip"));
  const expected = expectedMacosContainers(packageInfo);
  const expectedNames = new Set(expected.map((artifact) => artifact.name));
  for (const container of containers) {
    if (!expectedNames.has(container)) {
      throw new ReleaseVerificationError(`Unexpected macOS release artifact: ${container}`);
    }
  }
  for (const artifact of expected) {
    const matches = containers.filter((container) => container === artifact.name);
    if (matches.length === 0) {
      throw new ReleaseVerificationError(`Missing release artifact: ${artifact.name}`);
    }
    if (matches.length !== 1) {
      throw new ReleaseVerificationError(`Duplicate release artifact: ${artifact.name}`);
    }
  }
  return expected;
}

export function assertCodesignDisplay(display, bundleId) {
  if (!new RegExp(`^Identifier=${escapeRegex(bundleId)}$`, "m").test(display)) {
    throw new ReleaseVerificationError(`Unexpected bundle identifier; expected ${bundleId}`);
  }
  if (!DEVELOPER_ID_PATTERN.test(display)) {
    throw new ReleaseVerificationError("Code signature is not authorized by a Developer ID Application certificate");
  }
  if (!HARDENED_RUNTIME_PATTERN.test(display)) {
    throw new ReleaseVerificationError("Code signature is missing the hardened runtime flag");
  }
}

/** `codesign -dvv` of the Swift helper and of the app, which has passed assertCodesignDisplay. */
export function assertHelperSignature(helperDisplay, appDisplay) {
  const [authority] = DEVELOPER_ID_PATTERN.exec(appDisplay);
  if (DEVELOPER_ID_PATTERN.exec(helperDisplay)?.[0] !== authority) {
    throw new ReleaseVerificationError(
      "Swift helper must be signed with the same certificate as the app",
    );
  }
  if (!HARDENED_RUNTIME_PATTERN.test(helperDisplay)) {
    throw new ReleaseVerificationError("Swift helper is missing the hardened runtime flag");
  }
}

export function assertHelperEntitlements(entitlements) {
  const found = [...entitlements.matchAll(/<key>(.+?)<\/key>\s*<(\w+)/g)].map(
    ([, key, value]) => `${key}=${value}`,
  );
  if (found.join() !== `${HELPER_ENTITLEMENT}=true`) {
    throw new ReleaseVerificationError(
      `Swift helper entitlements must be ${HELPER_ENTITLEMENT}=true and nothing else, found ${found.join(", ") || "none"}`,
    );
  }
}

export function assertEntitlements(entitlements) {
  if (!new RegExp("<key>com\\.apple\\.security\\.cs\\.allow-jit</key>\\s*<true\\s*/>").test(entitlements)) {
    throw new ReleaseVerificationError("Missing required com.apple.security.cs.allow-jit entitlement");
  }
  for (const entitlement of FORBIDDEN_ENTITLEMENTS) {
    if (entitlements.includes(`<key>${entitlement}</key>`)) {
      throw new ReleaseVerificationError(`Found forbidden entitlement: ${entitlement}`);
    }
  }
}

export function assertMinimumSystemVersion(label, value, minimum) {
  if (value === "") {
    throw new ReleaseVerificationError(`${label} is missing; expected at least ${minimum}`);
  }
  // Both limits are the first version of a major release, so the major decides.
  if (!/^\d+(\.\d+)*$/.test(value) || Number.parseInt(value, 10) < Number.parseInt(minimum, 10)) {
    throw new ReleaseVerificationError(`${label} must be at least ${minimum}, found ${value}`);
  }
}

export function assertArchitecture(label, lipoOutput, expectedArchitecture) {
  const architectures = lipoOutput.trim().split(/\s+/u).filter(Boolean);
  // lipo names Intel binaries x86_64, electron-builder names them x64.
  const expectedName = expectedArchitecture === "x64" ? "x86_64" : expectedArchitecture;
  if (architectures.length !== 1 || architectures[0] !== expectedName) {
    throw new ReleaseVerificationError(
      `${label} architecture must be ${expectedArchitecture}, found ${architectures.join(", ") || "none"}`,
    );
  }
}

export function assertSwiftHelperResult(result) {
  if (result.status !== 0 && result.status !== 2 && result.status !== 3) {
    throw new ReleaseVerificationError(`Swift helper exited with undocumented status ${String(result.status)}`);
  }
  if (result.status !== 0 || result.stdout.trim() === "") return;
  for (const line of result.stdout.trim().split("\n")) {
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ReleaseVerificationError(`Swift helper emitted invalid JSON: ${message}`);
    }
    if (!Array.isArray(record) || record.length !== 9 || !record.every((field) => typeof field === "string")) {
      throw new ReleaseVerificationError("Swift helper success output must contain JSON arrays of exactly nine strings");
    }
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
