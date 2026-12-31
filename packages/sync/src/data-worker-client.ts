/** Writes to CommonHall's data Worker (workers/data): the part every sender shares. */
import { HttpClient, type FetchLike } from '@civic/congress-client';

export interface DataWorkerOptions {
  /** e.g. https://data.commonhall.org */
  baseUrl: string;
  /** The Worker's INGEST_TOKEN (a secret of the Edge Function, never of the site). */
  token: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** Every write there is idempotent (only changed rows are written), so retries are safe. */
export class DataWorkerClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(options: DataWorkerOptions) {
    if (!options.token) throw new Error('the data Worker needs a token');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.http = new HttpClient({
      fetch: options.fetch,
      sleep: options.sleep,
      maxAttempts: 3,
      headers: { authorization: `Bearer ${options.token}` },
    });
  }

  /** POST a JSON text. */
  protected async post<T>(path: string, body: string): Promise<T> {
    const response = await this.http.post(`${this.baseUrl}${path}`, body, 'application/json', 'application/json');
    return (await response.json()) as T;
  }
}
