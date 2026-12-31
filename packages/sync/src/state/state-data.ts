/**
 * The state sync's writes to CommonHall's data Worker (workers/data,
 * docs/decisions.md §133), which keeps state legislature data in Cloudflare D1. Every
 * write is idempotent (only changed rows are written), so HttpClient's retries are
 * safe. Nothing is deleted there: D1 keeps past sessions (§146).
 */
import { DataWorkerClient } from '../data-worker-client.ts';

export interface IngestItem {
  bill: Record<string, unknown>;
  sponsors?: Record<string, unknown>[];
  actions?: Record<string, unknown>[];
  votes?: { vote: Record<string, unknown>; positions: Record<string, unknown>[] }[];
}

export class StateDataClient extends DataWorkerClient {
  /** Write a page of bills (at most 50); returns rows written. */
  async ingestBills(items: IngestItem[]): Promise<number> {
    if (items.length === 0) return 0;
    const result = await this.post<{ written: number }>('/v1/ingest/bills', JSON.stringify({ items }));
    return result.written;
  }
}
