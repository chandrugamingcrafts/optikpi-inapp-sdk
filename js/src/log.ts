let debugEnabled = false;

export function setDebugEnabled(enabled: boolean): void {
  debugEnabled = enabled;
}

export function isDebugEnabled(): boolean {
  return debugEnabled;
}

export function logDebug(message: string, ...args: unknown[]): void {
  if (!debugEnabled) return;
  // eslint-disable-next-line no-console
  console.log(`[OptikpiInApp] ${message}`, ...args);
}

export function logWarn(message: string, ...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.warn(`[OptikpiInApp] ${message}`, ...args);
}
