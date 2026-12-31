let installing = false;

/**
 * Whether an update is being installed. The native updater closes every window before it quits, so
 * windows that normally hide on `close` have to let it through while this is true.
 */
export function isUpdateInstalling(): boolean {
  return installing;
}

/** Only `system/auto-updater.ts` starts and ends an install. */
export function setUpdateInstalling(value: boolean): void {
  installing = value;
}
