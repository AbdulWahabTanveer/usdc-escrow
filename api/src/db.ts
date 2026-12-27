import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export type Row = Record<string, unknown>;
export interface Sql {
  query<T = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** Postgres through pg, or PGlite (Postgres compiled to WASM) in tests and the local demo. */
export abstract class Db implements Sql {
  abstract query<T = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  abstract transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>;
  abstract close(): Promise<void>;
}

class PostgresDb extends Db {
  private readonly pool: pg.Pool;

  constructor(url: string) {
    super();
    this.pool = new pg.Pool({ connectionString: url });
    // An idle connection that drops emits 'error' on the pool, and unhandled that ends the process.
    this.pool.on('error', (error) => console.error('postgres connection lost', error.message));
  }

  async query<T>(text: string, params?: unknown[]): Promise<{ rows: T[] }> {
    return this.pool.query<T & pg.QueryResultRow>(text, params);
  }

  async transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const result = await work(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

class PgliteDb extends Db {
  private readonly pglite: PGlite;

  constructor(folder: string) {
    super();
    this.pglite = new PGlite(folder || undefined);
  }

  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[] }> {
    return this.pglite.query<T>(text, params);
  }

  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    return this.pglite.transaction((tx) => work(tx));
  }

  close(): Promise<void> {
    return this.pglite.close();
  }
}

export async function openDb(url: string): Promise<Db> {
  const db = url.startsWith('pglite:') ? new PgliteDb(url.slice('pglite:'.length)) : new PostgresDb(url);
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  await db.transaction(async (tx) => {
    for (const statement of schema.split(/;\s*$/m)) if (statement.trim()) await tx.query(statement);
  });
  return db;
}
