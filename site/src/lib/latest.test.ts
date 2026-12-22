import { describe, expect, it } from 'vitest';
import { latestOnly } from './latest';

describe('latestOnly', () => {
  it('accepts only the response to the latest change', async () => {
    const requests = latestOnly();
    const shown: string[] = [];
    const load = async (name: string, ms: number) => {
      const isLatest = requests.next();
      await new Promise((r) => setTimeout(r, ms));
      if (isLatest()) shown.push(name);
    };
    await Promise.all([load('slow, first', 20), load('fast, second', 1)]);
    expect(shown).toEqual(['fast, second']);
  });

  it('retires a request when the next change needs none', () => {
    const requests = latestOnly();
    const pending = requests.next();
    requests.next();
    expect(pending()).toBe(false);
  });
});
