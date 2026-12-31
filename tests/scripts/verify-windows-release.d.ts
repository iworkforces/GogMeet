export function expectedWindowsArtifacts(version: string): string[];

export function expectedWindowsBlockmaps(version: string): string[];

export function verifyWindowsReleaseInventory(opts?: {
  distDir?: string;
  requireUpdaterYml?: boolean;
  requireWinSign?: boolean;
  googleOAuthClientId?: string;
  verifySignature?: (path: string) => { ok: boolean; message: string };
  files?: string[];
}): {
  ok: boolean;
  version: string;
  expected: string[];
  missing: string[];
  message: string;
};
