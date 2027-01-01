/**
 * Asking for a discussion needs no account. The browser makes a random number for each item it
 * asks about and keeps it, so a request counts once and can be taken back, and two requests
 * from one browser have nothing in common.
 */
import { toText } from './base64url';

const KEY = 'commonhall-asked';

function read(): Record<string, string> {
  const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
}

/** The number this browser asked with, or null if it hasn't. */
export function askedToken(item: string): string | null {
  try {
    const token = read()[item];
    return typeof token === 'string' ? token : null;
  } catch {
    return null;
  }
}

export const newToken = (): string => toText(crypto.getRandomValues(new Uint8Array(16)).buffer);

/** Remember it, or with null forget it. Throws where the browser keeps nothing. */
export function keepToken(item: string, token: string | null): void {
  const { [item]: _, ...rest } = read();
  localStorage.setItem(KEY, JSON.stringify(token ? { ...rest, [item]: token } : rest));
}
