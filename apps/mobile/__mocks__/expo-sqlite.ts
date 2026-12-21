// Jest shim for expo-sqlite backed by Node's built-in SQLite (node:sqlite).
// Exercises the real SQL, CHECK constraints, transactions and WAL pragma of
// apps/mobile/src/storage/db.ts without native Android modules.
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

const txContext = new AsyncLocalStorage<boolean>();

type BindValue = string | number | bigint | null | Uint8Array;

function normalizeParams(params: unknown[]): BindValue[] {
  const flat = params.length === 1 && Array.isArray(params[0]) ? (params[0] as unknown[]) : params;
  return flat.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (typeof p === 'number' || typeof p === 'string' || typeof p === 'bigint') return p;
    if (p instanceof Uint8Array) return p;
    return String(p);
  });
}

function plainRow<T>(row: unknown): T {
  return { ...(row as object) } as T;
}

class MockSQLiteDatabase {
  private readonly raw: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly filePath: string) {
    this.raw = new DatabaseSync(filePath);
  }

  private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    if (txContext.getStore()) return Promise.resolve().then(fn);
    const run = () => fn();
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async execAsync(source: string): Promise<void> {
    return this.enqueue(() => {
      this.raw.exec(source);
    });
  }

  async runAsync(source: string, ...params: unknown[]): Promise<{ changes: number; lastInsertRowid: number }> {
    return this.enqueue(() => {
      const stmt = this.raw.prepare(source);
      const res = stmt.run(...normalizeParams(params));
      return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
    });
  }

  async getFirstAsync<T>(source: string, ...params: unknown[]): Promise<T | null> {
    return this.enqueue(() => {
      const stmt = this.raw.prepare(source);
      const row = stmt.get(...normalizeParams(params));
      return row === undefined ? null : plainRow<T>(row);
    });
  }

  async getAllAsync<T>(source: string, ...params: unknown[]): Promise<T[]> {
    return this.enqueue(() => {
      const stmt = this.raw.prepare(source);
      return stmt.all(...normalizeParams(params)).map((r) => plainRow<T>(r));
    });
  }

  private runTransaction(task: (txn: MockSQLiteDatabase) => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      if (txContext.getStore()) {
        await task(this);
        return;
      }
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        await txContext.run(true, () => task(this));
        this.raw.exec('COMMIT');
      } catch (err) {
        try {
          this.raw.exec('ROLLBACK');
        } catch {
          // transaction already rolled back
        }
        throw err;
      }
    });
  }

  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    return this.runTransaction(() => task());
  }

  async withExclusiveTransactionAsync(task: (txn: MockSQLiteDatabase) => Promise<void>): Promise<void> {
    return this.runTransaction(task);
  }

  async closeAsync(): Promise<void> {
    return this.enqueue(() => {
      if (!this.closed) {
        this.closed = true;
        this.raw.close();
      }
    });
  }

  async serializeAsync(): Promise<Uint8Array> {
    return this.enqueue(() => this.raw.serialize());
  }
}

export async function openDatabaseAsync(
  databaseName: string,
  _options?: unknown,
  directory?: string
): Promise<MockSQLiteDatabase> {
  if (databaseName === ':memory:') return new MockSQLiteDatabase(':memory:');
  let dir = directory ?? process.cwd();
  if (dir.startsWith('file://')) dir = fileURLToPath(dir);
  nodeFs.mkdirSync(dir, { recursive: true });
  return new MockSQLiteDatabase(nodePath.join(dir, databaseName));
}

export function openDatabaseSync(databaseName: string, _options?: unknown, directory?: string): MockSQLiteDatabase {
  let dir = directory ?? process.cwd();
  if (dir.startsWith('file://')) dir = fileURLToPath(dir);
  nodeFs.mkdirSync(dir, { recursive: true });
  return new MockSQLiteDatabase(databaseName === ':memory:' ? ':memory:' : nodePath.join(dir, databaseName));
}

export const defaultDatabaseDirectory = '/tmp/arsh-jest-db';
