import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountError } from './auth';
import { toBytes, toText } from './base64url';
import { accountMessage, confirmed, isCancel } from './passkeys';

const named = (name: string) => Object.assign(new Error(name), { name });

describe('passkeys', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('carry bytes as base64url text and back', () => {
    const bytes = new Uint8Array([0, 251, 255, 62, 63, 1]);
    expect(toText(bytes.buffer)).toBe('APv_Pj8B');
    expect(toBytes('APv_Pj8B')).toEqual(bytes);
  });

  it('stay quiet when the prompt is closed', () => {
    expect(isCancel(named('NotAllowedError'))).toBe(true);
    expect(isCancel(new AccountError(400, 'expired', 'That took too long.'))).toBe(false);
  });

  it('explain failures in plain words', () => {
    expect(accountMessage(new AccountError(429, 'slow_down', 'Wait a minute.'))).toBe('Wait a minute.');
    expect(accountMessage(named('InvalidStateError'))).toMatch(/already has a passkey/);
    expect(accountMessage(new TypeError('Failed to fetch'))).toMatch(/couldn’t reach/);
  });

  it('pass on any refusal but the one that asks for the passkey again', async () => {
    const refused = new AccountError(403, 'not_maintainer', 'This page is for maintainers.');
    await expect(confirmed(() => Promise.reject(refused))).rejects.toBe(refused);
    // Asked again: the prompt is closed, so the action isn't retried.
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ challenge: 'AA' })));
    vi.stubGlobal('navigator', { credentials: { get: () => Promise.reject(named('NotAllowedError')) } });
    const action = vi.fn(() => Promise.reject(new AccountError(403, 'confirm', 'Use your passkey again.')));
    await expect(confirmed(action)).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(action).toHaveBeenCalledTimes(1);
  });
});
