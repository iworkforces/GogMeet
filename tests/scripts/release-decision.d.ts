export type ReleaseState = "none" | "draft" | "published";

export function releaseState(draftFlags: string): ReleaseState;

export function decideRelease(state: {
  ref: string;
  version: string;
  tagExists: boolean;
  release: ReleaseState;
}): { runRelease: boolean; createTag: boolean; tag: string; reason: string };