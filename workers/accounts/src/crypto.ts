/** Random values and hashes. Everything secret is random and long, and stored only as a hash. */

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export function randomToken(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(text: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

// Crockford's alphabet: no I, L, O or U, so a code copied by hand has no lookalikes.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 32 letters and digits (160 random bits) in groups of four, to write down or save. */
export function recoveryCode(): string {
  // 256 is a multiple of 32, so every character is equally likely.
  const chars = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => ALPHABET[b % 32]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

/** The hash a recovery code is stored under, however it was typed; null if it can't be one. */
export async function recoveryHash(typed: string): Promise<string | null> {
  const code = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === 32 && [...code].every((c) => ALPHABET.includes(c)) ? sha256(`recovery:${code}`) : null;
}

/**
 * A person's id on Pol.is: the same each time in one discussion, different in every other,
 * so Pol.is can't put someone's views together. It is useless for finding the account.
 */
export async function polisId(secret: string, accountId: string, discussionId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`polis:${accountId}:${discussionId}`));
  return base64url(new Uint8Array(mac).slice(0, 16));
}
