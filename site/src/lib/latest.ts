/**
 * Keeps slow responses from overwriting newer ones. Call `next()` at the start of every
 * change (including changes that need no request) and check the function it returns
 * before using a response: it is true only until the next change.
 */
export function latestOnly(): { next: () => () => boolean } {
  let current = 0;
  return {
    next() {
      const id = ++current;
      return () => id === current;
    },
  };
}
