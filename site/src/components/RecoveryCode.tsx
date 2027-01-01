import { useEffect, useState } from 'preact/hooks';

interface Props {
  code: string;
  first: boolean;
  error: string;
  busy: boolean;
  onDone: () => void;
}

/** A new recovery code, shown this once. The browser asks before the page is left. */
export default function RecoveryCode({ code, first, error, busy, onDone }: Props) {
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
  const [copied, setCopied] = useState('');
  const copy = () =>
    navigator.clipboard.writeText(code).then(
      () => setCopied('Copied.'),
      () => setCopied('Your browser didn’t allow copying. Select the code and copy it.'),
    );
  return (
    <div class="card stack" aria-labelledby="code-h">
      <h2 id="code-h" class="h-small">
        {first ? 'Your account is ready. Keep this code' : 'Your new recovery code'}
      </h2>
      <p>
        If you ever lose your passkey, this code is the only way back in. We don’t have your email address, so we can’t
        reset it for you. Save it in a password manager or write it down.
      </p>
      <p class="recovery-code" translate={false}>
        {code}
      </p>
      <p class="cluster">
        <button type="button" onClick={copy}>
          Copy the code
        </button>
        <span class="small muted" role="status">
          {copied}
        </span>
      </p>
      {!first && (
        <p class="small muted">
          When you press the button below, any older code stops working and your other devices are signed out.
        </p>
      )}
      {error && (
        <p class="notice error" role="alert">
          {error}
        </p>
      )}
      <p>
        <button type="button" class="primary" onClick={onDone} disabled={busy}>
          I’ve saved it
        </button>
      </p>
    </div>
  );
}
