/**
 * Privacy check for discussions: open a discussion page signed out and then as a signed-in
 * resident, record every request the browser makes to pol.is, and fail if any contains the
 * account number or the person's place.
 *
 * Needs both Workers running locally, a build served at SITE that uses them (built with
 * PUBLIC_POLIS_SITE_ID set), and a discussion open there (docs/discussions.md):
 *
 *   SITE=http://localhost:4321/ DISCUSSION=<its id> npm run check:polis
 */
import { chromium, type Request } from 'playwright';

const SITE = (process.env.SITE ?? 'http://localhost:4321/').replace(/\/?$/, '/');
const DISCUSSION = process.env.DISCUSSION;
if (!DISCUSSION) throw new Error('Set DISCUSSION to the id of an open discussion.');
const PAGE = `${SITE}discussion/?id=${encodeURIComponent(DISCUSSION)}`;

const area = {
  label: 'Boston, MA 02201',
  state: 'MA',
  congressional_district: 8,
  state_upper_district: null,
  state_lower_district: null,
  city: 'ma-boston',
  council_district: 1,
};
const secrets = [area.label, '02201', 'ma-boston'];
const leaks: string[] = [];
const seen: { phase: string; url: string }[] = [];

function inspect(phase: string, req: Request) {
  const url = req.url();
  if (!/^https?:\/\/([a-z0-9-]+\.)*pol\.is\//.test(url)) return;
  seen.push({ phase, url });
  const haystack = [url, req.postData() ?? '', JSON.stringify(req.headers())].join('\n');
  const decoded = (() => {
    try {
      return decodeURIComponent(haystack);
    } catch {
      return haystack;
    }
  })();
  for (const s of secrets) if (haystack.includes(s) || decoded.includes(s)) leaks.push(`${phase}: ${s} in ${url}`);
}

const browser = await chromium.launch();
try {
  // 1. Signed out.
  const anon = await browser.newPage();
  anon.on('request', (r) => inspect('signed-out', r));
  await anon.goto(`${PAGE}&utm_source=test#frag`);
  await anon.locator('iframe').waitFor();
  const anonPolis = seen.filter((s) => s.phase === 'signed-out');
  if (anonPolis.some((s) => s.url.includes('xid='))) leaks.push('signed-out: an xid was sent');
  if (anonPolis.some((s) => /utm_source|frag/.test(s.url))) leaks.push('signed-out: query string or fragment sent');

  // 2. Signed in with a new account, on a device that remembers a place in Boston.
  const page = await (await browser.newContext()).newPage();
  const device = await page.context().newCDPSession(page);
  await device.send('WebAuthn.enable');
  await device.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  page.on('request', (r) => inspect('signed-in', r));
  await page.goto(`${SITE}account/`);
  await page.evaluate((a) => localStorage.setItem('commonhall-area', JSON.stringify(a)), area);
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByRole('button', { name: 'I’ve saved it' }).click();
  secrets.push(await page.locator('.account-number').innerText());
  await page.goto(PAGE);
  await page.locator('iframe').waitFor();
  const signedIn = seen.filter((s) => s.phase === 'signed-in');
  if (!signedIn.some((s) => /[?&]xid=[\w-]{22}(&|$)/.test(s.url)))
    leaks.push('signed-in: expected an id for this discussion to be sent (is PUBLIC_POLIS_SITE_ID set?)');

  console.log(`Requests to pol.is: ${anonPolis.length} signed out, ${signedIn.length} signed in`);
  for (const s of seen) console.log(`  [${s.phase}] ${s.url}`);

  page.on('dialog', (d) => void d.accept());
  await page.goto(`${SITE}account/`);
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await page.getByText(/are deleted/).waitFor();
} finally {
  await browser.close();
}

if (leaks.length) {
  console.error('FAIL\n' + leaks.join('\n'));
  process.exit(1);
}
console.log('OK: no account number or place reached pol.is.');
