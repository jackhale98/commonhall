/**
 * A D1 stand-in over node:sqlite for tests: the same SQLite engine D1 runs, with the
 * Worker's migrations applied and foreign keys on (as in D1).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Database, D1PreparedStatement, D1Result } from '../src/d1.ts';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

export function testDb(migrations: URL = MIGRATIONS): D1Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('pragma foreign_keys = on');
  for (const file of readdirSync(migrations).sort()) raw.exec(readFileSync(new URL(file, migrations), 'utf8'));

  const statement = (query: string, values: unknown[] = []): D1PreparedStatement & { exec(): D1Result<never> } => {
    const exec = () => {
      const stmt = raw.prepare(query);
      const args = values.map((v) => (typeof v === 'boolean' ? Number(v) : (v ?? null))) as SQLInputValue[];
      if (stmt.columns().length > 0) return { results: stmt.all(...args).map((r) => ({ ...r })) as never[] };
      const info = stmt.run(...args);
      return { results: [] as never[], meta: { changes: Number(info.changes) } };
    };
    return {
      bind: (...v: unknown[]) => statement(query, v),
      all: async () => exec() as never,
      first: async () => (exec().results[0] ?? null) as never,
      run: async () => exec(),
      exec,
    };
  };

  return {
    raw,
    prepare: (query) => statement(query),
    async batch(statements) {
      raw.exec('begin');
      try {
        const out = statements.map((s) => (s as ReturnType<typeof statement>).exec());
        raw.exec('commit');
        return out;
      } catch (error) {
        raw.exec('rollback');
        throw error;
      }
    },
  };
}

/** Store a row, with something in every other column that needs a value. */
export function put(db: ReturnType<typeof testDb>, table: string, values: Record<string, string | number>): void {
  const columns = db.raw.prepare(`select name, type, "notnull" as needed, dflt_value, pk from pragma_table_info(?)`);
  const row: Record<string, string | number> = { ...values };
  for (const c of columns.all(table) as {
    name: string;
    type: string;
    needed: number;
    dflt_value: unknown;
    pk: number;
  }[])
    if (c.needed && c.dflt_value === null && !(c.name in row)) row[c.name] = /text/i.test(c.type) ? 'x' : 0;
  const names = Object.keys(row);
  db.raw
    .prepare(`insert into ${table} (${names.join(', ')}) values (${names.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}
