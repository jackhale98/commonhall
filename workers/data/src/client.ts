/**
 * What a client is counted under for rate limits: its address, or for IPv6 its /64, the
 * smallest block one home gets. Used in memory for the count and never stored or logged.
 */
export const clientKey = (request: Request) => addressBlock(request, 4);

/** Wider, for new accounts: a /48, the largest block one customer usually gets. */
export const networkKey = (request: Request) => addressBlock(request, 3);

function addressBlock(request: Request, groupsKept: number): string {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups
    .slice(0, groupsKept)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}

/** A request's body as text, read no further than `max` bytes; null when it is longer. */
export async function readText(request: Request, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
