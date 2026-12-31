/**
 * What is deployed: the public API (index.ts), and Maintenance, which only another Worker
 * on the account can call, through a service binding. It has no address on the internet.
 * The accounts Worker calls it after checking that a maintainer is asking.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { allDiscussions, removeDiscussion, saveDiscussion, type Saved } from './discussions.ts';
import type { Env } from './index.ts';

export { default } from './index.ts';

export class Maintenance extends WorkerEntrypoint<Env> {
  save(input: unknown, create: boolean): Promise<Saved> {
    return saveDiscussion(this.env.DB, input, create);
  }
  remove(id: string): Promise<boolean> {
    return removeDiscussion(this.env.DB, id);
  }
  list() {
    return allDiscussions(this.env.DB);
  }
}
