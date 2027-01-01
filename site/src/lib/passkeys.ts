/**
 * Passkeys in the browser (docs/decisions.md §143): the accounts Worker makes each prompt and
 * checks the answer; this asks the device. Values travel as base64url text.
 */
import { AccountError, accountChanged, call, markSignedIn } from './auth';
import { toBytes, toText } from './base64url';

/** Whether this browser can use passkeys at all. */
export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function';
}

interface Described {
  id: string;
  type: 'public-key';
  transports?: AuthenticatorTransport[];
}
interface CreateOptions extends Omit<PublicKeyCredentialCreationOptions, 'challenge' | 'user' | 'excludeCredentials'> {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  excludeCredentials?: Described[];
}
interface GetOptions extends Omit<PublicKeyCredentialRequestOptions, 'challenge' | 'allowCredentials'> {
  challenge: string;
}

async function create(options: CreateOptions) {
  const made = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: options.excludeCredentials?.map((c) => ({ ...c, id: toBytes(c.id) })),
    },
  })) as PublicKeyCredential;
  const response = made.response as AuthenticatorAttestationResponse;
  return {
    id: made.id,
    rawId: made.id,
    type: made.type,
    clientExtensionResults: made.getClientExtensionResults(),
    response: {
      clientDataJSON: toText(response.clientDataJSON),
      attestationObject: toText(response.attestationObject),
    },
  };
}

async function get(options: GetOptions) {
  const used = (await navigator.credentials.get({
    publicKey: { ...options, challenge: toBytes(options.challenge), allowCredentials: [] },
  })) as PublicKeyCredential;
  const response = used.response as AuthenticatorAssertionResponse;
  return {
    id: used.id,
    rawId: used.id,
    type: used.type,
    clientExtensionResults: used.getClientExtensionResults(),
    response: {
      clientDataJSON: toText(response.clientDataJSON),
      authenticatorData: toText(response.authenticatorData),
      signature: toText(response.signature),
      ...(response.userHandle && { userHandle: toText(response.userHandle) }),
    },
  };
}

/** Make an account with a new passkey. Returns the recovery code, shown only now. */
export async function signUp(): Promise<string> {
  const response = await create(await call<CreateOptions>('sign-up/options', {}));
  const { recoveryCode } = await call<{ recoveryCode: string }>('sign-up', { response });
  markSignedIn();
  return recoveryCode;
}

/** Sign in. With `confirm`, only prove it is still the person signed in. */
export async function signIn(confirm = false): Promise<void> {
  const response = await get(await call<GetOptions>('sign-in/options', {}));
  try {
    await call('sign-in', { response, ...(confirm && { confirm }) });
  } catch (error) {
    if (error instanceof AccountError && error.code === 'unknown_passkey') void dropPasskey(response.id);
    throw error;
  }
  markSignedIn();
}

/** Add a passkey. After a recovery it returns the new recovery code. */
export async function addPasskey(): Promise<string | null> {
  const response = await create(await call<CreateOptions>('passkeys/options', {}));
  const { recoveryCode } = await call<{ recoveryCode?: string }>('passkeys', { response });
  accountChanged();
  return recoveryCode ?? null;
}

/** Say that a new recovery code is saved, which ends the one before. */
export const codeSaved = (code: string) => call('recovery-code/saved', { code });

/** Get back in with the recovery code. */
export async function recover(code: string): Promise<void> {
  await call('recover', { code });
  markSignedIn();
}

/** Do something that needs a passkey used in the last few minutes, asking for one if it's been longer. */
export async function confirmed<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof AccountError) || error.code !== 'confirm') throw error;
  }
  await signIn(true);
  return action();
}

/** Tell the device that a passkey no longer opens anything, where the browser can, so it stops offering it. */
export async function dropPasskey(credentialId: string): Promise<void> {
  const api = window.PublicKeyCredential as unknown as {
    signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  };
  await api?.signalUnknownCredential?.({ rpId: window.location.hostname, credentialId })?.catch(() => undefined);
}

const nameOf = (error: unknown) => (error as { name?: unknown } | null)?.name;

/** The person closed the prompt: nothing to say. */
export const isCancel = (error: unknown): boolean =>
  nameOf(error) === 'NotAllowedError' || nameOf(error) === 'AbortError';

/** What to tell someone when a step fails. */
export function accountMessage(error: unknown): string {
  // Written for the reader by the Worker.
  if (error instanceof AccountError) return error.message;
  if (nameOf(error) === 'InvalidStateError') return 'This device already has a passkey for your account.';
  if (nameOf(error) === 'SecurityError') return 'This browser won’t use passkeys on this page.';
  if (nameOf(error) === 'NotSupportedError' || nameOf(error) === 'ConstraintError')
    return 'This device can’t make the kind of passkey we need: one that checks it’s you with a fingerprint, face or PIN.';
  if (error instanceof TypeError) return 'We couldn’t reach the sign-in service. Check your connection and try again.';
  return 'Something went wrong. Please try again.';
}
