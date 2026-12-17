/**
 * The state sync's writes to CommonHall's data Worker (workers/data,
 * docs/decisions.md §133), which keeps state legislature data in Cloudflare D1. Every
 * write is idempotent (only changed rows are written; dropping old sessions twice
 * deletes nothing the second time), so HttpClient's retries are safe.
 */
import { HttpClient, type FetchLike } from '@civic/congress-client';

export interface StateDataOptions {
  /** e.g. https://data.commonhall.org */
  baseUrl: string;
  /** The Worker's INGEST_TOKEN (a secret of the Edge Function, never of the site). */
  token: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface IngestItem {
  bill: Record<string, unknown>;
  sponsors?: Record<string, unknown>[];
  actions?: Record<string, unknown>[];
  votes?: { vote: Record<string, unknown>; positions: Record<string, unknown>[] }[];
}

export class StateDataClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(options: StateDataOptions) {
    if (!options.token) throw new Error('StateDataClient requires a token');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.http = new HttpClient({
      fetch: options.fetch,
      sleep: options.sleep,
      maxAttempts: 3,
      headers: { authorization: `Bearer ${options.token}` },
    });
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await this.http.post(
      `${this.baseUrl}${path}`,
      JSON.stringify(body),
      'application/json',
      'application/json',
    );
    return (await response.json()) as T;
  }

  /** Write a page of bills (at most 50); returns rows written. */
  async ingestBills(items: IngestItem[]): Promise<number> {
    if (items.length === 0) return 0;
    const result = await this.post<{ written: number }>('/v1/ingest/bills', { items });
    return result.written;
  }

  /** Drop a state's older sessions, keeping the bills in `keep`; returns bills deleted. */
  async dropOldSessions(state: string, session: string, keep: string[]): Promise<number> {
    const result = await this.post<{ deleted: number }>('/v1/ingest/drop-sessions', { state, session, keep });
    return result.deleted;
  }
}
