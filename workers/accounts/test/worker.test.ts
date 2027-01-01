import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clientKey, networkKey } from '../../data/src/client.ts';
import {
  addFollowed,
  allDiscussions,
  clearRequests,
  dropUnfollowed,
  removeDiscussion,
  request as ask,
  requested,
  saveDiscussion,
} from '../../data/src/discussions.ts';
import { put, testDb } from '../../data/test/sqlite.ts';
import type { Env } from '../src/http.ts';
import worker from '../src/index.ts';
import { recoveryCode, recoveryHash } from '../src/crypto.ts';
import { Authenticator, type Claims } from './authenticator.ts';

const SITE = 'https://commonhall.org';
let db: ReturnType<typeof testDb>;
let data: ReturnType<typeof testDb>;
let env: Env;
beforeEach(() => {
  vi.useRealTimers();
  db = testDb(new URL('../migrations/', import.meta.url));
  data = testDb();
  put(data, 'bills', { id: '119-hr-1' });
  put(data, 'local_matters', { id: 'ma-boston-1' });
  const open = { limit: async () => ({ success: true }) };
  env = {
    DB: db,
    SITE_ORIGIN: SITE,
    RP_ID: 'commonhall.org',
    POLIS_KEY: 'k'.repeat(43),
    SIGN_IN_LIMITER: open,
    SIGN_UP_LIMITER: open,
    API_LIMITER: open,
    FOLLOW_LIMITER: open,
    DISCUSSIONS: {
      save: (input, create) => saveDiscussion(data, input, create),
      remove: (id) => removeDiscussion(data, id),
      list: () => allDiscussions(data),
      requested: () => requested(data),
      clearRequests: (type, id, until) => clearRequests(data, type, id, until),
      addFollowed: (list) => addFollowed(data, list),
      dropUnfollowed: (since) => dropUnfollowed(data, since),
    },
  };
});

/** A browser: keeps the one cookie, and sends the site's origin unless told otherwise. */
class Browser {
  cookie = '';
  last!: Response;
  async call(route: string, body?: unknown, extra: Record<string, string> = {}): Promise<any> {
    const [method, path] = route.split(' ') as [string, string];
    const headers = new Headers({ origin: SITE, 'content-type': 'application/json', ...extra });
    if (this.cookie) headers.set('cookie', this.cookie);
    this.last = await worker.fetch(
      new Request(`https://accounts.commonhall.org${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      }),
      env,
    );
    const set = this.last.headers.get('set-cookie');
    if (set) this.cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0]!;
    return this.last.json();
  }
  async signUp(key = new Authenticator(), claims?: Claims) {
    const options = await this.call('POST /v1/sign-up/options');
    return { key, ...(await this.call('POST /v1/sign-up', { response: key.create(options, claims) })) };
  }
  async signIn(key: Authenticator, claims?: Claims, extra?: object) {
    const options = await this.call('POST /v1/sign-in/options');
    key.counter += 1;
    return this.call('POST /v1/sign-in', { response: key.get(options, claims), ...extra });
  }
  async addPasskey(key = new Authenticator()) {
    const options = await this.call('POST /v1/passkeys/options');
    if (this.last.status !== 200) return options;
    return this.call('POST /v1/passkeys', { response: key.create(options) });
  }
}

const count = (table: string) => (db.raw.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
const later = (seconds: number) => vi.useFakeTimers({ now: Date.now() + seconds * 1000, toFake: ['Date'] });

describe('signing up and in', () => {
  it('makes an account from a passkey alone and stores nothing about the person', async () => {
    const b = new Browser();
    const { recoveryCode: code } = await b.signUp();
    expect(b.last.status).toBe(200);
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(b.last.headers.get('set-cookie')).toMatch(
      /^__Host-session=[\w-]{43}; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict$/,
    );
    const columns = ['accounts', 'passkeys', 'sessions', 'follows'].map((t) =>
      db.raw
        .prepare(`select name from pragma_table_info('${t}')`)
        .all()
        .map((r) => r.name),
    );
    // A new column is a decision: say why in docs/accounts-security.md, then add it here.
    expect(columns).toEqual([
      ['id', 'recovery_hash', 'new_recovery_hash', 'recovery_used', 'maintainer'],
      ['id', 'account_id', 'public_key', 'counter', 'added_on'],
      ['token_hash', 'account_id', 'expires_at', 'trusted_until'],
      ['account_id', 'target_type', 'target_id'],
    ]);
    // Neither the cookie nor the recovery code can be read back out of the database.
    const dump = JSON.stringify(
      ['accounts', 'sessions', 'passkeys', 'challenges'].map((t) => db.raw.prepare(`select * from ${t}`).all()),
    );
    expect(dump).not.toContain(b.cookie.split('=')[1]);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(code.replace(/-/g, ''));
  });

  it('signs in with the passkey, and replaces the session it had', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    const old = b.cookie;
    await b.signIn(key);
    expect(b.last.status).toBe(200);
    expect(b.cookie).not.toBe(old);
    expect(count('sessions')).toBe(1);
    const account = await b.call('GET /v1/account');
    expect(account).toMatchObject({ maintainer: false, trusted: true, recovering: false, follows: [] });
    expect(account.passkeys).toHaveLength(1);
  });

  it.each([
    ['another site’s page', { origin: 'https://evil.example' }],
    ['a sister site on the same domain', { origin: 'https://library.commonhall.org' }],
    ['another domain’s passkey', { rpId: 'evil.example' }],
    ['a device that did not check its owner', { flags: 0x01 }],
  ] as [string, Claims][])('refuses %s', async (_name, claims) => {
    const b = new Browser();
    expect((await b.signUp(new Authenticator(), claims)).error).toBe('passkey_refused');
    expect(count('accounts')).toBe(0);
    const { key } = await b.signUp();
    const thief = new Browser();
    expect((await thief.signIn(key, claims)).error).toBe('passkey_refused');
    expect(thief.cookie).toBe('');
  });

  it('refuses an answer used twice, too late, or for another purpose', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    const options = await b.call('POST /v1/sign-in/options');
    key.counter = 5;
    const response = key.get(options);
    await b.call('POST /v1/sign-in', { response });
    expect(b.last.status).toBe(200);
    expect((await b.call('POST /v1/sign-in', { response })).error).toBe('expired');
    const signUp = await b.call('POST /v1/sign-up/options');
    expect((await b.call('POST /v1/sign-in', { response: key.get(signUp) })).error).toBe('expired');
    const slow = await b.call('POST /v1/sign-in/options');
    later(301);
    key.counter = 6;
    expect((await b.call('POST /v1/sign-in', { response: key.get(slow) })).error).toBe('expired');
  });

  it('refuses a copied passkey whose count falls behind, and one it has never seen', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    key.counter = 9;
    await b.signIn(key);
    key.counter = 3;
    expect((await b.signIn(key)).error).toBe('passkey_refused');
    expect((await b.signIn(new Authenticator())).error).toBe('unknown_passkey');
  });

  it('refuses a forged signature', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    const forger = new Authenticator();
    const options = await b.call('POST /v1/sign-in/options');
    const response = { ...forger.get(options), id: key.id.toString('base64url'), rawId: key.id.toString('base64url') };
    expect((await b.call('POST /v1/sign-in', { response })).error).toBe('passkey_refused');
  });

  it.each([null, {}, { id: 1 }, { id: 'x', response: {} }, { id: 'x', response: { clientDataJSON: '%%%' } }])(
    'refuses a malformed answer: %j',
    async (response) => {
      const b = new Browser();
      for (const route of ['POST /v1/sign-up', 'POST /v1/sign-in']) {
        expect((await b.call(route, { response })).error).toBe('passkey_refused');
      }
    },
  );
});

describe('sessions', () => {
  it('end after 30 days, on signing out, and everywhere at once', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { key } = await a.signUp();
    await b.signIn(key);
    const kept = a.cookie;
    await a.call('POST /v1/sign-out');
    expect(a.cookie).toBe('');
    a.cookie = kept;
    expect((await a.call('GET /v1/account')).error).toBe('signed_out');
    await b.call('GET /v1/account');
    expect(b.last.status).toBe(200);
    await a.signIn(key);
    await a.call('POST /v1/sign-out/everywhere');
    expect((await b.call('GET /v1/account')).error).toBe('signed_out');
    await b.signIn(key);
    // Kept to the end of the day, which hides when they signed in.
    expect(db.raw.prepare('select expires_at % 86400 as s from sessions').get()).toMatchObject({ s: 0 });
    later(31 * 86_400 + 1);
    expect((await b.call('GET /v1/account')).error).toBe('signed_out');
  });

  it('need a passkey again, after ten minutes, for anything that changes how the account is reached', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    later(601);
    for (const route of [
      'POST /v1/account/delete',
      'POST /v1/passkeys/options',
      'POST /v1/passkeys/remove',
      'POST /v1/recovery-code',
      'POST /v1/passkeys',
    ]) {
      expect((await b.call(route)).error, route).toBe('confirm');
    }
    await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    expect(b.last.status).toBe(200);
    await b.signIn(key);
    await b.call('POST /v1/account/delete');
    expect(b.last.status).toBe(200);
  });
});

describe('attacks a review found', () => {
  // October 2026: a script on another commonhall.org site can set a cookie that only looks
  // like ours, and it can come first.
  it.each(['\u00a0', '\t', 'x', 'y=1 '])('ignores a planted cookie named with %j', async (before) => {
    const [victim, thief] = [new Browser(), new Browser()];
    await victim.signUp();
    await thief.signUp();
    const { id } = await victim.call('GET /v1/account');
    const own = victim.cookie;
    victim.cookie = `a=b; ${before}${thief.cookie}; ${own}`;
    expect((await victim.call('GET /v1/account')).id).toBe(id);
    victim.cookie = `a=b; ${own}`;
    expect((await victim.call('GET /v1/account')).id).toBe(id);
  });

  it('opens no session for a passkey removed, or used elsewhere, while it was being checked', async () => {
    const [a, b] = [new Browser(), new Browser()];
    await a.signUp();
    const second = new Authenticator();
    await a.addPasskey(second);
    // Changes the database after the passkey is checked and before the session is stored.
    const during = (sql: string) => {
      const batch = db.batch.bind(db);
      env.DB = { ...db, prepare: db.prepare.bind(db), batch: async (s) => (db.raw.exec(sql), batch(s)) };
    };
    during(`update passkeys set counter = 99 where id = '${second.id.toString('base64url')}'`);
    expect((await b.signIn(second)).error).toBe('passkey_refused');
    db.raw.exec('update passkeys set counter = 0');
    during(`delete from passkeys where id = '${second.id.toString('base64url')}'`);
    expect((await b.signIn(second)).error).toBe('passkey_refused');
    expect(b.cookie).toBe('');
    expect(count('sessions')).toBe(1);
  });

  it('refuses to confirm with another account’s passkey', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { key } = await a.signUp();
    const { key: other } = await b.signUp();
    expect((await a.signIn(other, undefined, { confirm: true })).error).toBe('other_account');
    await a.signIn(key, undefined, { confirm: true });
    expect(a.last.status).toBe(200);
    expect((await new Browser().signIn(key, undefined, { confirm: true })).error).toBe('other_account');
  });

  it('forgets when a passkey was last used once that no longer matters', async () => {
    const b = new Browser();
    await b.signUp();
    const trusted = () => (db.raw.prepare('select trusted_until as t from sessions').get() as { t: number }).t;
    await worker.scheduled(null, env);
    expect(trusted()).toBeGreaterThan(0);
    later(601);
    await worker.scheduled(null, env);
    expect(trusted()).toBe(0);
  });
});

describe('passkeys and recovery', () => {
  it('ends other sessions with a new recovery code', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { key } = await a.signUp();
    await b.signIn(key);
    const { recoveryCode: code } = await a.call('POST /v1/recovery-code');
    await b.call('GET /v1/account');
    expect(b.last.status).toBe(200);
    await a.call('POST /v1/recovery-code/saved', { code });
    expect((await b.call('GET /v1/account')).error).toBe('signed_out');
    await a.call('GET /v1/account');
    expect(a.last.status).toBe(200);
  });

  it('never leaves someone with a dead code when a new one is lost on the way', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { recoveryCode: first, key } = await a.signUp();
    expect((await a.call('GET /v1/account')).codeSaved).toBe(false);
    await a.call('POST /v1/recovery-code/saved', { code: first });
    expect((await a.call('GET /v1/account')).codeSaved).toBe(true);
    // Made, but never seen or never confirmed: both work.
    const { recoveryCode: second } = await a.call('POST /v1/recovery-code');
    await b.call('POST /v1/recover', { code: first });
    expect(b.last.status).toBe(200);
    await b.call('POST /v1/recover', { code: second });
    expect(b.last.status).toBe(200);
    expect((await b.call('POST /v1/recovery-code/saved', { code: first })).error).toBe('wrong_code');
    await b.call('POST /v1/recovery-code/saved', { code: second });
    expect(b.last.status).toBe(200);
    expect((await a.call('POST /v1/recover', { code: first })).error).toBe('wrong_code');
    // Another account's code confirms nothing.
    await a.signIn(key);
    const { recoveryCode: others } = await new Browser().signUp();
    expect((await a.call('POST /v1/recovery-code/saved', { code: others })).error).toBe('wrong_code');
  });

  it('replaces a used code even after confirming with a passkey in between', async () => {
    const b = new Browser();
    const { recoveryCode: code, key } = await b.signUp();
    await b.call('POST /v1/recover', { code });
    await b.signIn(key, undefined, { confirm: true });
    expect((await b.call('GET /v1/account')).recovering).toBe(true);
    expect((await b.addPasskey()).recoveryCode).toMatch(/^.{39}$/);
  });

  it('adds and removes passkeys, but never the last, and signs out other browsers on removal', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { key } = await a.signUp();
    const second = new Authenticator();
    await a.addPasskey(second);
    expect(a.last.status).toBe(200);
    await b.signIn(second);
    await a.call('POST /v1/passkeys/remove', { id: second.id.toString('base64url') });
    expect(a.last.status).toBe(200);
    expect((await b.call('GET /v1/account')).error).toBe('signed_out');
    expect((await a.call('POST /v1/passkeys/remove', { id: key.id.toString('base64url') })).error).toBe('last_passkey');
  });

  it('holds an account to ten passkeys', async () => {
    const b = new Browser();
    await b.signUp();
    for (let i = 0; i < 9; i++) await b.addPasskey();
    expect(b.last.status).toBe(200);
    expect((await b.addPasskey()).error).toBe('too_many');
    expect(count('passkeys')).toBe(10);
  });

  it('gets back in with the recovery code, which the next passkey replaces', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { recoveryCode: code } = await a.signUp();
    expect((await b.call('POST /v1/recover', { code: recoveryCode() })).error).toBe('wrong_code');
    // Typed in lower case without the dashes.
    await b.call('POST /v1/recover', { code: code.replace(/-/g, '').toLowerCase() });
    expect(b.last.status).toBe(200);
    expect((await a.call('GET /v1/account')).error).toBe('signed_out');
    const { recoveryCode: next } = await b.addPasskey();
    expect(next).toMatch(/^.{39}$/);
    await b.call('POST /v1/recovery-code/saved', { code: next });
    // Only a recovery gives a new code; a passkey added later doesn't.
    expect(await b.addPasskey()).toEqual({});
    const c = new Browser();
    expect((await c.call('POST /v1/recover', { code })).error).toBe('wrong_code');
    await c.call('POST /v1/recover', { code: next });
    expect(c.last.status).toBe(200);
  });

  it('reads a code however it is typed', async () => {
    const code = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ';
    expect(await recoveryHash('o1 23 4567 89ab cdef ghjk mnpq rstv wxyz')).toBe(await recoveryHash(code));
    expect(await recoveryHash('short')).toBeNull();
  });
});

describe('one account can’t reach another', () => {
  it('keeps follows, passkeys and prompts apart', async () => {
    const [a, b] = [new Browser(), new Browser()];
    const { key } = await a.signUp();
    await b.signUp();
    await b.addPasskey();
    await a.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    expect((await b.call('GET /v1/account')).follows).toEqual([]);
    await b.call('POST /v1/follows/remove', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    expect((await a.call('GET /v1/account')).follows).toHaveLength(1);
    await b.call('POST /v1/passkeys/remove', { id: key.id.toString('base64url') });
    expect(b.last.status).toBe(409);
    // A prompt given to A can't be answered in B's session.
    const options = await a.call('POST /v1/passkeys/options');
    const answer = { response: new Authenticator().create(options) };
    expect((await b.call('POST /v1/passkeys', answer)).error).toBe('passkey_refused');
    expect((await a.call('GET /v1/account')).passkeys).toHaveLength(1);
    // Nor can one person's passkey be claimed for another account.
    expect((await b.addPasskey(key)).error).toBe('passkey_exists');
  });

  it('gives each account its own Pol.is id, the same every time and unlike the account’s', async () => {
    const [a, b] = [new Browser(), new Browser()];
    await a.signUp();
    await b.signUp();
    const polis = async (who: Browser, discussion?: string) => (await who.call('POST /v1/polis-id', { discussion })).id;
    const id = await polis(a, 'rent-boston');
    expect(await polis(a, 'rent-boston')).toBe(id);
    expect(await polis(b, 'rent-boston')).not.toBe(id);
    // Another discussion can't be joined up with this one.
    expect(await polis(a, 'bikes')).not.toBe(id);
    expect((await a.call('POST /v1/polis-id')).error).toBe('bad_request');
    expect((await a.call('GET /v1/account')).id).not.toBe(id);
  });

  it('deletes everything with the account', async () => {
    const b = new Browser();
    await b.signUp();
    await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    await b.call('POST /v1/account/delete');
    expect(b.cookie).toBe('');
    expect(['accounts', 'passkeys', 'sessions', 'follows', 'challenges'].map(count)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe('follows', () => {
  it('stop at 500 and refuse what can’t be followed', async () => {
    const b = new Browser();
    await b.signUp();
    for (let i = 0; i < 10; i++) {
      const targets = Array.from({ length: 50 }, (_, n) => ({ type: 'bill', id: `119-hr-${i * 50 + n}` }));
      await b.call('POST /v1/follows', { targets });
      expect(b.last.status).toBe(200);
    }
    expect((await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-s-1' }] })).error).toBe('too_many');
    // Something already followed is still fine.
    await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    expect(b.last.status).toBe(200);
    expect(count('follows')).toBe(500);
    for (const targets of [
      [],
      'x',
      [null],
      [{ type: 'account', id: 'x' }],
      [{ type: 'bill', id: '<script>' }],
      [{ type: 'bill', id: 'x'.repeat(201) }],
      Array(51).fill({ type: 'bill', id: 'x' }),
    ])
      expect((await b.call('POST /v1/follows', { targets })).error).toBe('bad_request');
  });
});

describe('maintainers', () => {
  const discussion = {
    id: 'rent-boston',
    title: 'Should Boston cap rents?',
    prompt: 'The council is considering a cap on rent increases.',
    jurisdiction: 'ma-boston',
    status: 'draft',
    residency_required: true,
  };
  const promote = async (b: Browser) => {
    const { id } = await b.call('GET /v1/account');
    db.raw.prepare('update accounts set maintainer = 1 where id = ?').run(id);
  };

  it('are the only ones who can see drafts or write discussions', async () => {
    const b = new Browser();
    expect((await b.call('GET /v1/admin/discussions')).error).toBe('signed_out');
    await b.signUp();
    expect((await b.call('GET /v1/admin/discussions')).error).toBe('not_maintainer');
    const save = { discussion, create: true, maintainer: true };
    expect((await b.call('POST /v1/admin/discussions', save)).error).toBe('not_maintainer');
    expect(await allDiscussions(data)).toEqual([]);
  });

  it('create, change and see discussions, each save in the log', async () => {
    const b = new Browser();
    await b.signUp();
    await promote(b);
    await b.call('POST /v1/admin/discussions', { discussion, create: true });
    expect(b.last.status).toBe(200);
    expect((await b.call('POST /v1/admin/discussions', { discussion, create: true })).message).toMatch(
      /already exists/,
    );
    await b.call('POST /v1/admin/discussions', { discussion: { ...discussion, status: 'open' } });
    const { discussions } = await b.call('GET /v1/admin/discussions');
    expect(discussions).toMatchObject([{ id: 'rent-boston', status: 'open', residency_required: true }]);
    const log = db.raw.prepare('select action, discussion_id from maintainer_log order by rowid').all();
    expect(log.map((r) => ({ ...r }))).toEqual([
      { action: 'create', discussion_id: 'rent-boston' },
      // The refused one is there too: it is logged before it is tried.
      { action: 'create', discussion_id: 'rent-boston' },
      { action: 'change', discussion_id: 'rent-boston' },
    ]);
  });

  it('delete a discussion, the follows of it and nothing else', async () => {
    const [b, reader] = [new Browser(), new Browser()];
    await reader.signUp();
    expect((await reader.call('POST /v1/admin/discussions/delete', { id: 'rent-boston' })).error).toBe(
      'not_maintainer',
    );
    const { key } = await b.signUp();
    await promote(b);
    await b.call('POST /v1/admin/discussions', { discussion, create: true });
    await b.call('POST /v1/admin/discussions', { discussion: { ...discussion, id: 'bikes' }, create: true });
    await reader.call('POST /v1/follows', {
      targets: [
        { type: 'discussion', id: 'rent-boston' },
        { type: 'discussion', id: 'bikes' },
      ],
    });
    const { discussions } = await b.call('GET /v1/admin/discussions');
    expect(discussions.map((d: { followers: number }) => d.followers)).toEqual([1, 1]);
    later(601);
    expect((await b.call('POST /v1/admin/discussions/delete', { id: 'rent-boston' })).error).toBe('confirm');
    await b.signIn(key);
    await b.call('POST /v1/admin/discussions/delete', { id: 'rent-boston' });
    expect(b.last.status).toBe(200);
    expect((await allDiscussions(data)).map((d) => d.id)).toEqual(['bikes']);
    expect(count('follows')).toBe(1);
    expect((await b.call('POST /v1/admin/discussions/delete', { id: 'rent-boston' })).message).toMatch(/doesn’t exist/);
    const last = db.raw.prepare('select action, discussion_id from maintainer_log order by rowid desc limit 1').get();
    expect({ ...last }).toEqual({ action: 'delete', discussion_id: 'rent-boston' });
  });

  it('stop being one when the recovery code is used, until it is set again by hand', async () => {
    const [a, thief] = [new Browser(), new Browser()];
    const { recoveryCode: code } = await a.signUp();
    await promote(a);
    await thief.call('POST /v1/recover', { code });
    expect((await thief.call('POST /v1/admin/discussions', { discussion, create: true })).error).toBe('not_maintainer');
    await thief.addPasskey();
    expect((await thief.call('POST /v1/admin/discussions', { discussion, create: true })).error).toBe('not_maintainer');
  });

  it('publish nothing that can’t be logged, and the log is cleared after a year', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const b = new Browser();
    await b.signUp();
    await promote(b);
    expect((await b.call('POST /v1/admin/discussions', { create: true })).error).toBe('bad_request');
    expect(count('maintainer_log')).toBe(1);
    later(366 * 86_400);
    await worker.scheduled(null, env);
    expect(count('maintainer_log')).toBe(0);
    vi.useRealTimers();
    await b.signUp();
    await promote(b);
    db.raw.exec('drop table maintainer_log');
    expect((await b.call('POST /v1/admin/discussions', { discussion, create: true })).error).toBe('failed');
    expect(await allDiscussions(data)).toEqual([]);
    log.mockRestore();
  });

  it('need a recent passkey to write, and lose access the moment the flag goes', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    await promote(b);
    later(601);
    expect((await b.call('POST /v1/admin/discussions', { discussion, create: true })).error).toBe('confirm');
    await b.signIn(key);
    await b.call('POST /v1/admin/discussions', { discussion, create: true });
    expect(b.last.status).toBe(200);
    db.raw.exec('update accounts set maintainer = 0');
    expect((await b.call('GET /v1/admin/discussions')).error).toBe('not_maintainer');
  });

  it.each([
    [{ id: 'Bad Id' }, /lowercase/],
    [{ title: 'x' }, /title/],
    [{ jurisdiction: 'mars!' }, /jurisdiction/],
    [{ jurisdiction: 'federal', district: 3 }, /district/],
    [{ target_type: 'bill' }, /both/],
    [{ target_type: 'account', target_id: 'x' }, /about/],
    [{ status: 'deleted' }, /status/],
    [{ opens_at: '2027-02-01', closes_at: '2027-01-01' }, /close after/],
    [{ opens_at: 'soon' }, /date/],
  ])('can’t save %j', async (change, message) => {
    expect(await saveDiscussion(data, { ...discussion, ...change }, true)).toMatchObject({
      ok: false,
      message: expect.stringMatching(message),
    });
  });
});

describe('the data Worker', () => {
  const followed = () => data.raw.prepare('select target_type, target_id from followed_targets order by 1, 2').all();

  it('hears what anyone follows, never who, so the syncs keep it', async () => {
    const [a, b] = [new Browser(), new Browser()];
    await a.signUp();
    await b.signUp();
    const bill = { type: 'bill', id: '119-hr-1' };
    const matter = { type: 'local_matter', id: 'ma-boston-1' };
    await a.call('POST /v1/follows', { targets: [bill, { type: 'discussion', id: 'rent-boston' }] });
    await b.call('POST /v1/follows', { targets: [bill, matter] });
    // At once, and without the discussion.
    expect(followed()).toEqual([
      { target_type: 'bill', target_id: '119-hr-1' },
      { target_type: 'local_matter', target_id: 'ma-boston-1' },
    ]);
    // Still followed by one of them: kept. Followed by nobody: gone with the hourly list.
    await b.call('POST /v1/follows/remove', { targets: [bill, matter] });
    later(61);
    await worker.scheduled(null, env);
    expect(followed()).toEqual([{ target_type: 'bill', target_id: '119-hr-1' }]);
  });

  it('hears of a follow that only partly fitted, and of more than one page of them', async () => {
    const b = new Browser();
    await b.signUp();
    db.raw.exec(`with recursive n (i) as (select 1 union all select i + 1 from n where i < 499)
      insert into follows select (select id from accounts), 'member', 'M' || i from n`);
    const both = ['119-hr-1', '119-hr-2'].map((id) => ({ type: 'bill', id }));
    expect((await b.call('POST /v1/follows', { targets: both })).error).toBe('too_many');
    expect(followed()).toEqual([{ target_type: 'bill', target_id: '119-hr-1' }]);
    db.raw.exec(`with recursive n (i) as (select 1 union all select i + 1 from n where i < 4500)
      insert into follows select (select id from accounts), 'bill', 'x-' || i from n`);
    const pages: number[] = [];
    env.DISCUSSIONS.addFollowed = async (list) => void pages.push(list.length);
    await worker.scheduled(null, env);
    expect(pages).toEqual([2000, 2000, 1000]);
  });

  it('being down doesn’t stop a follow or the clean-up, but /health says so', async () => {
    const b = new Browser();
    await b.signUp();
    env.DISCUSSIONS.addFollowed = async () => {
      throw new Error('down');
    };
    await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: '119-hr-1' }] });
    expect(b.last.status).toBe(200);
    later(31 * 86_400);
    await expect(worker.scheduled(null, env)).rejects.toThrow('down');
    expect(count('sessions')).toBe(0);
    await b.call('GET /health');
    expect(b.last.status).toBe(503);
  });

  it('gives maintainers what people asked to discuss, and takes an item off the list', async () => {
    const b = new Browser();
    await b.signUp();
    const token = 'a'.repeat(22);
    await ask(data, { type: 'bill', id: '119-hr-1', token, on: true });
    expect((await b.call('GET /v1/admin/discussions')).error).toBe('not_maintainer');
    expect((await b.call('POST /v1/admin/requests/clear', { type: 'bill', id: '119-hr-1', until: 9e9 })).error).toBe(
      'not_maintainer',
    );
    db.raw.exec('update accounts set maintainer = 1');
    const { requests } = await b.call('GET /v1/admin/discussions');
    expect(requests).toMatchObject([{ target_type: 'bill', target_id: '119-hr-1', requests: 1 }]);
    const until = requests[0].latest;
    await b.call('POST /v1/admin/requests/clear', { type: 'bill', id: '119-hr-1', until });
    expect(b.last.status).toBe(200);
    expect((await b.call('GET /v1/admin/discussions')).requests).toEqual([]);
    expect((await b.call('POST /v1/admin/requests/clear', { type: 'bill', id: '119-hr-1', until })).error).toBe(
      'bad_request',
    );
  });
});

describe('the edges', () => {
  it('act only for the site’s own pages', async () => {
    const b = new Browser();
    await b.signUp();
    for (const origin of ['https://evil.example', 'https://library.commonhall.org', 'http://commonhall.org', 'null']) {
      expect((await b.call('GET /v1/account', undefined, { origin })).error).toBe('wrong_origin');
      expect((await b.call('POST /v1/account/delete', {}, { origin })).error).toBe('wrong_origin');
    }
    const plain = await worker.fetch(new Request('https://accounts.commonhall.org/v1/account'), env);
    expect(plain.status).toBe(403);
    expect(count('accounts')).toBe(1);
    expect(b.last.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(b.last.headers.get('cache-control')).toBe('no-store');
    // A form can post text/plain without a CORS check.
    expect((await b.call('POST /v1/account/delete', {}, { 'content-type': 'text/plain' })).error).toBe('bad_request');
  });

  it('limits each client, sign-in more tightly, and counts an IPv6 home as one', async () => {
    const seen: string[] = [];
    env.SIGN_IN_LIMITER = { limit: async ({ key }) => (seen.push(key), { success: false }) };
    const b = new Browser();
    expect((await b.call('POST /v1/sign-in/options', {}, { 'cf-connecting-ip': '203.0.113.9' })).error).toBe(
      'slow_down',
    );
    expect(seen).toEqual(['203.0.113.9']);
    expect(count('challenges')).toBe(0);
    const key = (ip: string) => clientKey(new Request(SITE, { headers: { 'cf-connecting-ip': ip } }));
    expect(key('2001:db8:1:2:aaaa::1')).toBe(key('2001:db8:1:2:ffff:1:2:3'));
    expect(key('2001:db8::1')).toBe(key('2001:0db8:0:0:5::'));
    expect(key('2001:db8:1:2::1')).not.toBe(key('2001:db8:1:3::1'));
    const network = (ip: string) => networkKey(new Request(SITE, { headers: { 'cf-connecting-ip': ip } }));
    expect(network('2001:db8:1:2::1')).toBe(network('2001:db8:1:3::1'));
    expect(network('203.0.113.9')).toBe('203.0.113.9');
  });

  it('limits new accounts and signed-in requests separately', async () => {
    const b = new Browser();
    const { key } = await b.signUp();
    env.SIGN_UP_LIMITER = { limit: async () => ({ success: false }) };
    expect((await b.call('POST /v1/sign-up/options')).error).toBe('slow_down');
    await b.signIn(key);
    expect(b.last.status).toBe(200);
    env.FOLLOW_LIMITER = { limit: async () => ({ success: false }) };
    expect((await b.call('POST /v1/follows', { targets: [{ type: 'bill', id: 'x' }] })).error).toBe('slow_down');
    await b.call('GET /v1/account');
    expect(b.last.status).toBe(200);
    env.API_LIMITER = { limit: async () => ({ success: false }) };
    expect((await b.call('GET /v1/account')).error).toBe('slow_down');
  });

  it('answers the browser’s CORS question for the one site, with cookies', async () => {
    const answer = await worker.fetch(
      new Request('https://accounts.commonhall.org/v1/follows', { method: 'OPTIONS', headers: { origin: SITE } }),
      env,
    );
    expect(answer.status).toBe(204);
    expect(Object.fromEntries(answer.headers)).toMatchObject({
      'access-control-allow-origin': SITE,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST',
      'access-control-allow-headers': 'content-type',
    });
  });

  it('refuses huge or odd bodies and unknown paths', async () => {
    const b = new Browser();
    expect((await b.call('POST /v1/recover', { code: 'x'.repeat(70_000) })).error).toBe('bad_request');
    expect(b.last.status).toBe(413);
    expect((await b.call('POST /v1/recover', [1])).error).toBe('bad_request');
    for (const route of ['GET /v1/nothing', 'GET /constructor', 'GET /v1/recover', 'DELETE /v1/account'])
      expect((await b.call(route)).error).toBe('not_found');
  });

  it('says nothing about what went wrong inside', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    env.DB = {
      prepare: () => {
        throw new Error('secret value 123');
      },
    } as never;
    const b = new Browser();
    expect(await b.call('POST /v1/sign-in/options')).toEqual({
      error: 'failed',
      message: 'Something went wrong. Please try again.',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret value');
    log.mockRestore();
  });

  it('clears what has expired every hour, and /health notices when that stops', async () => {
    const b = new Browser();
    await b.signUp();
    await b.call('POST /v1/sign-in/options');
    later(31 * 86_400);
    await b.call('GET /health');
    expect(b.last.status).toBe(503);
    await worker.scheduled(null, env);
    expect([count('sessions'), count('challenges'), count('accounts')]).toEqual([0, 0, 1]);
    await b.call('GET /health');
    expect(b.last.status).toBe(200);
    later(4 * 3600);
    await b.call('GET /health');
    expect(b.last.status).toBe(503);
  });

  it('stops new accounts when a day has had too many', async () => {
    const b = new Browser();
    await b.signUp();
    const c = new Browser();
    const waiting = new Authenticator().create(await c.call('POST /v1/sign-up/options'));
    // A second passkey is not a new account.
    await b.addPasskey();
    expect({ ...db.raw.prepare('select n from new_accounts').get() }).toEqual({ n: 1 });
    db.raw.exec('update new_accounts set n = 1000');
    expect((await new Browser().call('POST /v1/sign-up/options')).error).toBe('busy');
    // Someone who had already asked is refused as well, and the health check says so.
    expect(waiting).toBeTruthy();
    expect((await c.call('POST /v1/sign-up', { response: waiting })).error).toBe('busy');
    await worker.scheduled(null, env);
    expect(await b.call('GET /health')).toEqual({ ok: false, cleanUp: true, signUp: false });
    expect(b.last.status).toBe(503);
  });
});
