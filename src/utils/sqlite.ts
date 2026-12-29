import type { SqlJsConfig, SqlJsStatic, InitSqlJsStatic } from 'sql.js';
import { defaultFileAdapter, FileAdapter, getNodeRequire, isNodeRuntime } from './io';

export type SqliteMaybePromise<T> = T | Promise<T>;

export interface SqliteStatementAdapter {
  all(...params: unknown[]): SqliteMaybePromise<any[]>;
  get(...params: unknown[]): SqliteMaybePromise<any>;
  /**
   * Execute the statement. Callers performing inserts (for example
   * `SnapProcessor.addAudioToButton`) expect a result containing
   * `lastInsertRowid`.
   */
  run(...params: unknown[]): SqliteMaybePromise<any>;
  /** Release any native resources held by the prepared statement. */
  finalize?(): SqliteMaybePromise<void>;
}

export interface SqliteDatabaseAdapter {
  prepare(sql: string): SqliteMaybePromise<SqliteStatementAdapter>;
  exec(sql: string): SqliteMaybePromise<void>;
  close(): SqliteMaybePromise<void>;
}

/**
 * Options passed to a sqlite adapter when opening a database.
 */
export interface SqliteAdapterOpenOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  /** File adapter available for adapters that need temporary files. */
  fileAdapter?: FileAdapter;
}

/**
 * Pluggable SQLite backend.
 *
 * Implement this interface to use a custom SQLite engine (for example
 * Expo SQLite) instead of the default better-sqlite3 / sql.js backend.
 * Methods may be synchronous or return promises.
 */
export interface SqliteAdapter {
  open(
    input: string | Uint8Array | ArrayBuffer | Buffer,
    options?: SqliteAdapterOpenOptions
  ): SqliteMaybePromise<SqliteOpenResult>;
}

export interface SqliteOpenOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  fileAdapter?: FileAdapter;
  sqliteAdapter?: SqliteAdapter;
}

export interface SqliteOpenResult {
  db: SqliteDatabaseAdapter;
  cleanup?: () => SqliteMaybePromise<void>;
}

let sqlJsConfig: SqlJsConfig | null = null;
let sqlJsPromise: Promise<SqlJsStatic> | null = null;

export function configureSqlJs(config: SqlJsConfig): void {
  sqlJsConfig = { ...(sqlJsConfig ?? {}), ...config };
}

async function getSqlJsBrowser(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    const isBrowser = typeof globalThis !== 'undefined' && (globalThis as any).window !== undefined;
    if (!isBrowser) throw new Error('Must be run in a browser');
    const window = (globalThis as any).window;
    if (!('initSqlJs' in window)) throw new Error('Need to add sql-wasm.js script element to DOM');
    const initSqlJs = window.initSqlJs as InitSqlJsStatic;
    sqlJsPromise = initSqlJs(sqlJsConfig ?? {});
  }
  return sqlJsPromise;
}

function createSqlJsAdapter(db: {
  prepare: (sql: string) => any;
  exec: (sql: string) => { values?: unknown[][] }[];
  getRowsModified: () => number;
  close: () => void;
}): SqliteDatabaseAdapter {
  return {
    prepare(sql: string): SqliteStatementAdapter {
      return {
        all(...params: unknown[]): any[] {
          const stmt = db.prepare(sql);
          try {
            if (params.length > 0) {
              stmt.bind(params);
            }
            const rows: any[] = [];
            while (stmt.step()) {
              rows.push(stmt.getAsObject() as Record<string, unknown>);
            }
            return rows;
          } finally {
            stmt.free();
          }
        },
        get(...params: unknown[]): any {
          const stmt = db.prepare(sql);
          try {
            if (params.length > 0) {
              stmt.bind(params);
            }
            return stmt.step() ? stmt.getAsObject() : undefined;
          } finally {
            stmt.free();
          }
        },
        run(...params: unknown[]): any {
          const stmt = db.prepare(sql);
          try {
            if (params.length > 0) {
              stmt.bind(params);
            }
            stmt.step();
          } finally {
            stmt.free();
          }
          const result = db.exec('SELECT last_insert_rowid() AS id');
          const rawRowId = result[0]?.values?.[0]?.[0];
          const lastInsertRowid =
            typeof rawRowId === 'number'
              ? rawRowId
              : rawRowId === null || rawRowId === undefined
                ? undefined
                : Number(rawRowId);
          return {
            changes: db.getRowsModified(),
            lastInsertRowid,
            lastInsertRowId: lastInsertRowid,
          };
        },
      };
    },
    exec(sql: string): void {
      db.exec(sql);
    },
    close(): void {
      db.close();
    },
  };
}

function getBetterSqlite3(): typeof import('better-sqlite3') {
  try {
    const nodeRequire = getNodeRequire();
    return nodeRequire('better-sqlite3') as typeof import('better-sqlite3');
  } catch {
    throw new Error('better-sqlite3 is not available in this environment.');
  }
}

export function requireBetterSqlite3(): typeof import('better-sqlite3') {
  return getBetterSqlite3();
}

function wrapBetterSqliteDatabase(
  db: InstanceType<typeof import('better-sqlite3')>
): SqliteDatabaseAdapter {
  return db as unknown as SqliteDatabaseAdapter;
}

/**
 * Default SQLite adapter backed by better-sqlite3 in Node and sql.js in the browser.
 */
export const defaultSqliteAdapter: SqliteAdapter = {
  async open(input, options: SqliteAdapterOpenOptions = {}): Promise<SqliteOpenResult> {
    const fileAdapter = options.fileAdapter ?? defaultFileAdapter;

    if (typeof input === 'string') {
      if (!isNodeRuntime()) {
        throw new Error('SQLite file paths are not supported in browser environments.');
      }
      const Database = getBetterSqlite3();
      const db = new Database(input, {
        readonly: options.readonly ?? true,
        fileMustExist: options.fileMustExist ?? false,
      });
      return { db: wrapBetterSqliteDatabase(db) };
    }

    const { readBinaryFromInput, mkTempDir, writeBinaryToPath, removePath, join } = fileAdapter;
    const data = await readBinaryFromInput(input);

    if (!isNodeRuntime()) {
      const SQL = await getSqlJsBrowser();
      const db = new SQL.Database(data);
      return { db: createSqlJsAdapter(db) };
    }

    const tempDir = await mkTempDir('aac-sqlite-');
    try {
      const dbPath = join(tempDir, 'input.sqlite');
      await writeBinaryToPath(dbPath, data);

      const Database = getBetterSqlite3();
      const db = new Database(dbPath, {
        readonly: options.readonly ?? true,
      });
      const cleanup = async (): Promise<void> => {
        try {
          db.close();
        } finally {
          try {
            await removePath(tempDir, { recursive: true, force: true });
          } catch (error) {
            console.warn('Failed to clean up temporary SQLite files:', error);
          }
        }
      };

      return { db: wrapBetterSqliteDatabase(db), cleanup };
    } catch (error) {
      try {
        await removePath(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures and preserve the original error.
      }
      throw error;
    }
  },
};

export async function openSqliteDatabase(
  input: string | Uint8Array | ArrayBuffer | Buffer,
  options: SqliteOpenOptions = {}
): Promise<SqliteOpenResult> {
  const fileAdapter = options.fileAdapter ?? defaultFileAdapter;
  const adapter = options.sqliteAdapter ?? defaultSqliteAdapter;
  return await adapter.open(input, {
    readonly: options.readonly,
    fileMustExist: options.fileMustExist,
    fileAdapter,
  });
}

/**
 * Close a database returned by openSqliteDatabase, running any adapter cleanup.
 */
export async function closeSqliteDatabase(result: SqliteOpenResult): Promise<void> {
  if (result.cleanup) {
    await result.cleanup();
    return;
  }
  await result.db.close();
}

/**
 * Convenience helpers that await prepare() and the statement method.
 */
export async function sqliteAll<T = any>(
  db: SqliteDatabaseAdapter,
  sql: string,
  ...params: unknown[]
): Promise<T[]> {
  const stmt = await db.prepare(sql);
  try {
    return (await stmt.all(...params)) as T[];
  } finally {
    await stmt.finalize?.();
  }
}

export async function sqliteGet<T = any>(
  db: SqliteDatabaseAdapter,
  sql: string,
  ...params: unknown[]
): Promise<T | undefined> {
  const stmt = await db.prepare(sql);
  try {
    return (await stmt.get(...params)) as T | undefined;
  } finally {
    await stmt.finalize?.();
  }
}

export async function sqliteRun(
  db: SqliteDatabaseAdapter,
  sql: string,
  ...params: unknown[]
): Promise<any> {
  const stmt = await db.prepare(sql);
  try {
    return await stmt.run(...params);
  } finally {
    await stmt.finalize?.();
  }
}

export async function sqliteExec(db: SqliteDatabaseAdapter, sql: string): Promise<void> {
  await db.exec(sql);
}

/**
 * Run a callback inside a SQLite transaction using explicit BEGIN/COMMIT/ROLLBACK
 * statements. This works for both synchronous and asynchronous adapters.
 */
export async function withSqliteTransaction<T>(
  db: SqliteDatabaseAdapter,
  callback: () => SqliteMaybePromise<T>
): Promise<T> {
  await db.exec('BEGIN');
  try {
    const result = await callback();
    await db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors and rethrow the original error.
    }
    throw error;
  }
}
