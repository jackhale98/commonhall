/** A passkey made of node:crypto, for tests: ES256, no attestation, user verified. */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest();
const b64 = (v: Buffer) => v.toString('base64url');

/** Just enough CBOR: small ints, byte strings, text and maps. */
function cbor(v: number | string | Buffer | Map<number | string, unknown>): Buffer {
  const head = (major: number, n: number) =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 256
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x as number)])]);
}

export interface Claims {
  origin?: string;
  rpId?: string;
  /** 0x01 present, 0x04 verified. */
  flags?: number;
}

export class Authenticator {
  readonly id = randomBytes(16);
  counter = 0;
  userHandle = '';
  private readonly key: KeyObject;
  private readonly cose: Buffer;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = privateKey;
    const { x, y } = publicKey.export({ format: 'jwk' });
    this.cose = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(x!, 'base64url')],
        [-3, Buffer.from(y!, 'base64url')],
      ]),
    );
  }

  private data(type: string, challenge: string, c: Claims, extra = Buffer.alloc(0), at = 0) {
    const client = Buffer.from(
      JSON.stringify({ type, challenge, origin: c.origin ?? 'https://commonhall.org', crossOrigin: false }),
    );
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const flags = Buffer.from([(c.flags ?? 0x05) | at]);
    return { client, auth: Buffer.concat([sha(c.rpId ?? 'commonhall.org'), flags, count, extra]) };
  }

  create(options: { challenge: string; user: { id: string } }, claims: Claims = {}) {
    this.userHandle = options.user.id;
    const length = Buffer.from([0, this.id.length]);
    const attested = Buffer.concat([Buffer.alloc(16), length, this.id, this.cose]);
    const { client, auth } = this.data('webauthn.create', options.challenge, claims, attested, 0x40);
    const attestation = cbor(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', auth],
      ]),
    );
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(client), attestationObject: b64(attestation), transports: ['internal'] },
    };
  }

  get(options: { challenge: string }, claims: Claims = {}) {
    const { client, auth } = this.data('webauthn.get', options.challenge, claims);
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(client),
        authenticatorData: b64(auth),
        signature: b64(sign('sha256', Buffer.concat([auth, sha(client)]), this.key)),
        userHandle: this.userHandle,
      },
    };
  }
}
