import { useEffect, useRef, useState } from 'preact/hooks';
import {
  AccountError,
  account,
  accountChanged,
  call,
  followMany,
  isFramed,
  markSignedOut,
  safeNext,
  takePendingFollow,
  type Account,
} from '../lib/auth';
import { hasAccounts } from '../lib/config';
import { count, formatDate } from '../lib/format';
import {
  accountMessage,
  addPasskey,
  codeSaved,
  confirmed,
  dropPasskey,
  isCancel,
  passkeysSupported,
  recover,
  signIn,
  signUp,
} from '../lib/passkeys';
import { href } from '../lib/paths';
import AdminLink from './AdminLink';
import FindMyReps from './FindMyReps';
import RecoveryCode from './RecoveryCode';

type Phase = 'loading' | 'signed-out' | 'recovering' | 'code' | 'signed-in' | 'deleted' | 'unconfigured' | 'framed';

export default function AccountPanel() {
  const [phase, setPhase] = useState<Phase>(hasAccounts ? 'loading' : 'unconfigured');
  const [who, setWho] = useState<Account | null>(null);
  const [code, setCode] = useState<{ text: string; first: boolean } | null>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!hasAccounts) return;
    if (isFramed()) return setPhase('framed');
    settle().catch((e: unknown) => {
      setError(accountMessage(e));
      setPhase('signed-out');
    });
  }, []);

  /** Load the account; on arriving, finish a follow started while signed out and go back. */
  async function settle(arriving = true) {
    const loaded = await account();
    setWho(loaded);
    if (!loaded) return setPhase('signed-out');
    if (arriving) {
      const pending = takePendingFollow();
      const next = safeNext(new URLSearchParams(window.location.search).get('next'));
      let followed = true;
      if (pending)
        await followMany(pending.targets).catch((e: unknown) => {
          followed = false;
          setNotice(`You’re signed in, but those follows didn’t go through. ${accountMessage(e)}`);
        });
      const destination = (pending && safeNext(pending.returnTo)) ?? next;
      if (destination && followed && !loaded.recovering) return window.location.replace(destination);
    }
    setPhase('signed-in');
  }

  /** Run one step, saying what went wrong if it did. Closing the passkey prompt is not a mistake. */
  async function run(step: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await step();
    } catch (e) {
      if (needsCodeAgain(e)) {
        setNotice(
          'It’s been more than ten minutes, so please enter your recovery code again. If you have a passkey that works, go back and sign in with it instead.',
        );
        setPhase('recovering');
      } else if (!isCancel(e)) {
        setError(accountMessage(e));
        top.current?.scrollIntoView({ block: 'nearest' });
      }
      // Signed out meanwhile: show the way back in rather than a page that can't do anything.
      if ((e as { code?: string }).code === 'signed_out') setPhase('signed-out');
    } finally {
      setBusy(false);
    }
  }

  /**
   * After getting in with the recovery code there may be no passkey to confirm with, so a
   * passkey prompt would lead nowhere.
   */
  const sure = <T,>(action: () => Promise<T>) => (who?.recovering ? action() : confirmed(action));
  const needsCodeAgain = (e: unknown) => who?.recovering && e instanceof AccountError && e.code === 'confirm';

  const show = (text: string, first: boolean) => {
    setCode({ text, first });
    setPhase('code');
  };
  const reload = async () => {
    accountChanged();
    await settle(false);
  };

  const join = () => run(async () => show(await signUp(), true));
  const enter = () =>
    run(async () => {
      await signIn();
      await settle();
    });
  const submitCode = (e: Event) => {
    e.preventDefault();
    void run(async () => {
      await recover(typed);
      setTyped('');
      await settle(false);
    });
  };
  const add = () =>
    run(async () => {
      const fresh = await sure(addPasskey);
      if (fresh) return show(fresh, false);
      await reload();
      setNotice('Passkey added. It can sign you in from now on.');
    });
  const remove = (id: string) =>
    run(async () => {
      if (!window.confirm('Remove this passkey? It stops working here, and your other devices are signed out.')) return;
      await sure(() => call('passkeys/remove', { id }));
      void dropPasskey(id);
      await reload();
      setNotice('Passkey removed.');
    });
  const newCode = () =>
    run(async () => {
      const { recoveryCode } = await sure(() => call<{ recoveryCode: string }>('recovery-code', {}));
      show(recoveryCode, false);
    });
  const signOut = (everywhere: boolean) =>
    run(async () => {
      await call(everywhere ? 'sign-out/everywhere' : 'sign-out', {});
      markSignedOut();
      setWho(null);
      setPhase('signed-out');
    });
  const deleteAccount = () =>
    run(async () => {
      if (!window.confirm('Delete your account and everything you follow? This can’t be undone.')) return;
      const passkeys = who?.passkeys ?? [];
      await sure(() => call('account/delete', {}));
      for (const p of passkeys) void dropPasskey(p.id);
      markSignedOut();
      setWho(null);
      setPhase('deleted');
    });

  if (phase === 'unconfigured') return <p class="notice">Accounts aren’t switched on for this copy of the site.</p>;
  if (phase === 'framed')
    return (
      <p class="notice">
        For your safety, this page doesn’t work inside another site.{' '}
        <a href={href('account/')} target="_blank" rel="noopener">
          Open it in its own tab
        </a>
        .
      </p>
    );
  if (phase === 'loading') return <p aria-live="polite">Checking your sign-in…</p>;
  if (phase === 'deleted')
    return (
      <p class="notice" role="status">
        Your account and everything in it are deleted. Backups are gone within 30 days. If your device still lists a
        CommonHall passkey, you can delete it there.
      </p>
    );
  if (phase === 'code' && code)
    return (
      <RecoveryCode
        code={code.text}
        first={code.first}
        error={error}
        busy={busy}
        onDone={() =>
          run(async () => {
            await codeSaved(code.text);
            setCode(null);
            setPhase('loading');
            accountChanged();
            // Saved, so nothing is lost by starting over if the account can't be read just now.
            await settle(code.first).catch(() => window.location.reload());
          })
        }
      />
    );

  const messages = (
    <div ref={top} class="account-messages">
      {notice && (
        <p class="notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p class="notice error" role="alert">
          {error}
        </p>
      )}
    </div>
  );

  if (phase === 'recovering')
    return (
      <div class="stack">
        {messages}
        <form class="card stack" onSubmit={submitCode}>
          <h2 class="h-small">Use your recovery code</h2>
          <p class="muted">You got it when you made your account. Capitals, spaces and dashes don’t matter.</p>
          <div class="field">
            <label for="code">Recovery code</label>
            <input
              id="code"
              type="text"
              class="code-input"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck={false}
              required
              maxLength={100}
              value={typed}
              onInput={(e) => setTyped(e.currentTarget.value)}
            />
          </div>
          <p class="cluster">
            <button type="submit" class="primary" disabled={busy}>
              {busy ? 'Checking…' : 'Get back in'}
            </button>
            <button type="button" onClick={() => setPhase('signed-out')}>
              Back
            </button>
          </p>
        </form>
      </div>
    );

  if (phase === 'signed-out')
    return (
      <div class="stack">
        {messages}
        {!passkeysSupported() && (
          <p class="notice error">
            This browser doesn’t support passkeys, which are how you sign in here. An up-to-date Chrome, Safari, Firefox
            or Edge does.
          </p>
        )}
        <div class="card stack">
          <h2 class="h-small">Create an account</h2>
          <p>
            No email, no password, no name. Your phone or computer makes a passkey, and you sign in with your
            fingerprint, face or PIN.
          </p>
          <p>
            <button type="button" class="primary" onClick={join} disabled={busy || !passkeysSupported()}>
              Create an account
            </button>
          </p>
        </div>
        <div class="card stack">
          <h2 class="h-small">Already have one?</h2>
          <p class="cluster">
            <button type="button" onClick={enter} disabled={busy || !passkeysSupported()}>
              Sign in with your passkey
            </button>
            <button type="button" class="link-button" onClick={() => setPhase('recovering')} disabled={busy}>
              Lost your passkey?
            </button>
          </p>
        </div>
        <p class="small muted">
          Had an account here before January 2027? Those ended when we stopped keeping email addresses. Please make a
          new one.
        </p>
      </div>
    );

  if (!who) return null;
  return (
    <div class="stack">
      {messages}
      {who.recovering && (
        <p class="notice">
          <strong>You got in with your recovery code.</strong> Add a passkey on this device now. You’ll get a new code
          to replace the one you used.
        </p>
      )}
      {!who.recovering && !who.codeSaved && (
        <p class="notice">
          <strong>You haven’t saved a recovery code.</strong> Without one, losing your passkey means losing this
          account.{' '}
          <button type="button" class="link-button" onClick={newCode} disabled={busy}>
            Make one now
          </button>
        </p>
      )}
      <div class="card stack">
        <h2 class="h-small">You’re signed in</h2>
        <p class="cluster">
          <a class="button primary" href={href('feed/')}>
            Your feed
          </a>
          <a class="button" href={href('following/')}>
            Manage follows
          </a>
          <AdminLink variant="button" />
          <button type="button" onClick={() => signOut(false)} disabled={busy}>
            Sign out
          </button>
        </p>
      </div>

      <div class="card stack">
        <h2 class="h-small">Passkeys</h2>
        {who.passkeys.length === 1 && (
          <p class="muted">
            You have one. If your phone and computer don’t share passkeys, add a second on the other one, so losing a
            device doesn’t lock you out.
          </p>
        )}
        <ul class="passkey-list">
          {who.passkeys.map((p, i) => (
            <li key={p.id}>
              <span>
                <strong>Passkey {i + 1}</strong> <span class="small muted">added {formatDate(p.addedOn)}</span>
              </span>
              {who.passkeys.length > 1 && (
                <button
                  type="button"
                  class="link-button"
                  aria-label={`Remove passkey ${i + 1}`}
                  onClick={() => remove(p.id)}
                  disabled={busy}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        <p>
          <button type="button" class={who.recovering ? 'primary' : undefined} onClick={add} disabled={busy}>
            Add a passkey on this device
          </button>
        </p>
      </div>

      <div class="card stack">
        <h2 class="h-small">Recovery code</h2>
        <p class="muted">
          The way back in if you lose every passkey. Lost the code, or someone saw it? Make a new one.
        </p>
        <p>
          <button type="button" onClick={newCode} disabled={busy}>
            Make a new code
          </button>
        </p>
      </div>

      <FindMyReps />

      <div class="card stack">
        <h2 class="h-small">What we hold about you</h2>
        <ul class="small">
          <li>
            A random account number: <code class="account-number">{who.id}</code>
          </li>
          <li>{count(who.passkeys.length, 'passkey')}: the public half, a count of uses, and the day it was added</li>
          <li>{count(who.follows.length, 'follow')}, without when</li>
          <li>A scrambled copy of your recovery code</li>
          <li>
            For each browser you’re signed in on, a scrambled copy of its random sign-in key and the day it expires. Not
            which device it is, or where it is
          </li>
          {who.maintainer && <li>That you’re a maintainer, and a year’s record of the discussions you changed</li>}
        </ul>
        <p class="small muted">
          Nothing else: no email, name, address, location or districts. <a href={href('privacy/')}>More on privacy</a>
        </p>
        <p class="cluster">
          <button type="button" onClick={() => signOut(true)} disabled={busy}>
            Sign out everywhere
          </button>
          <button type="button" class="danger" onClick={deleteAccount} disabled={busy}>
            Delete my account
          </button>
        </p>
      </div>
    </div>
  );
}
