/**
 * The part of Cloudflare's D1 binding this Worker uses, declared here so the code
 * type-checks without the Workers type package and runs in tests against node:sqlite
 * (test/sqlite.ts).
 */
export interface D1Result<T> {
  results: T[];
  meta?: { changes?: number; /** The database's size in bytes after the query. */ size_after?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<D1Result<unknown>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  /** Runs the statements in one transaction, in order. */
  batch(statements: D1PreparedStatement[]): Promise<D1Result<unknown>[]>;
}

/** D1 refuses more than 100 bound values in one statement. */
export const MAX_BINDINGS = 100;
