import { useState } from 'preact/hooks';

/** A new recovery code, shown this once. Leaving needs a deliberate press. */
export default function RecoveryCode({ code, first, onDone }: { code: string; first: boolean; onDone: () => void }) {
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
      {!first && <p class="small muted">The old code no longer works, and your other devices are signed out.</p>}
      <p>
        <button type="button" class="primary" onClick={onDone}>
          I’ve saved it
        </button>
      </p>
    </div>
  );
}
