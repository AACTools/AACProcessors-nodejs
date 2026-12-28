import path from 'path';
import { SnapProcessor } from '../../src/processors/snapProcessor';
import { TouchChatProcessor } from '../../src/processors/touchchatProcessor';
import { SnapValidator } from '../../src/validation/snapValidator';
import * as nodeEntry from '../../src/index.node';
import { getProcessor as getAnalyzeProcessor } from '../../src/core/analyze';
import { TouchChatValidator } from '../../src/validation/touchChatValidator';
import { readSnapUsage } from '../../src/processors/snap/helpers';
import {
  defaultSqliteAdapter,
  sqliteAll,
  sqliteGet,
  sqliteRun,
  type SqliteAdapter,
  type SqliteDatabaseAdapter,
  type SqliteStatementAdapter,
} from '../../src/utils/sqlite';
import { defaultFileAdapter } from '../../src/utils/io';

/**
 * Wrap the default adapter so every operation returns a Promise.
 * This simulates an asynchronous engine such as Expo SQLite.
 */
function createAsyncRecordingAdapter(): {
  adapter: SqliteAdapter;
  opens: Array<{ input: unknown; readonly?: boolean; fileMustExist?: boolean }>;
} {
  const opens: Array<{ input: unknown; readonly?: boolean; fileMustExist?: boolean }> = [];

  const wrapDatabase = (db: SqliteDatabaseAdapter): SqliteDatabaseAdapter => ({
    async prepare(sql: string): Promise<SqliteStatementAdapter> {
      const stmt = await db.prepare(sql);
      return {
        async all(...params: unknown[]) {
          return await stmt.all(...params);
        },
        async get(...params: unknown[]) {
          return await stmt.get(...params);
        },
        async run(...params: unknown[]) {
          return await stmt.run(...params);
        },
        async finalize() {
          await stmt.finalize?.();
        },
      };
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
    async close() {
      await db.close();
    },
  });

  const adapter: SqliteAdapter = {
    async open(input, options) {
      opens.push({
        input,
        readonly: options?.readonly,
        fileMustExist: options?.fileMustExist,
      });
      const result = await defaultSqliteAdapter.open(input, options);
      return {
        db: wrapDatabase(result.db),
        cleanup: result.cleanup ? async () => await result.cleanup?.() : undefined,
      };
    },
  };

  return { adapter, opens };
}

describe('SqliteAdapter support', () => {
  const snapFile = path.join(__dirname, '../assets/snap/example.spb');
  const subZipFile = path.join(__dirname, '../assets/snap/example.sub.zip');
  const touchchatFile = path.join(__dirname, '../assets/excel/example.ce');

  it('uses the provided adapter when loading a Snap file', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();
    const processor = new SnapProcessor(null, { sqliteAdapter: adapter });

    const tree = await processor.loadIntoTree(snapFile);

    expect(Object.keys(tree.pages).length).toBeGreaterThan(0);
    expect(opens.length).toBeGreaterThan(0);
    expect(opens[0].readonly).toBe(true);
  });

  it('forwards sqliteAdapter through getProcessor for Snap formats and .sub.zip', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();

    for (const file of [snapFile, subZipFile]) {
      const processor = nodeEntry.getProcessor(file, { sqliteAdapter: adapter });
      expect(processor).toBeInstanceOf(SnapProcessor);
      const tree = await processor.loadIntoTree(file);
      expect(Object.keys(tree.pages).length).toBeGreaterThan(0);
    }
    expect(opens.length).toBeGreaterThanOrEqual(2);
  });

  it('forwards sqliteAdapter through the core analyze getProcessor', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();

    const processor = getAnalyzeProcessor('snap', { sqliteAdapter: adapter });
    const tree = await processor.loadIntoTree(snapFile);

    expect(Object.keys(tree.pages).length).toBeGreaterThan(0);
    expect(opens.length).toBe(1);
  });

  it('uses the provided adapter when loading a TouchChat file from a buffer', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();
    const processor = new TouchChatProcessor({ sqliteAdapter: adapter });

    const tree = await processor.loadIntoTree(touchchatFile);

    expect(Object.keys(tree.pages).length).toBeGreaterThan(0);
    expect(opens.length).toBeGreaterThan(0);
    expect(opens[0].readonly).toBe(true);
  });

  it('passes the adapter to validators', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();
    const buffer = (await import('fs')).readFileSync(snapFile);

    const result = await new SnapValidator({ sqliteAdapter: adapter }).validate(
      buffer,
      path.basename(snapFile),
      buffer.length
    );

    expect(result.format).toBe('snap');
    expect(opens.length).toBeGreaterThan(0);
  });

  it('passes the adapter to TouchChatValidator.validateFile', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();

    const result = await TouchChatValidator.validateFile(touchchatFile, undefined, adapter);

    expect(result.format).toBe('touchchat');
    expect(opens.length).toBeGreaterThan(0);
  });

  it('passes the adapter to readSnapUsage', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();

    const entries = await readSnapUsage(snapFile, undefined, adapter);

    expect(Array.isArray(entries)).toBe(true);
    expect(opens.length).toBe(1);
  });

  it('cleans up the temporary directory when opening binary input fails', async () => {
    const removedPaths: string[] = [];
    const tempDir = '/tmp/aac-sqlite-test-failure';
    const fileAdapter = {
      ...defaultFileAdapter,
      mkTempDir: async () => tempDir,
      join: (...parts: string[]) => parts.join('/'),
      writeBinaryToPath: async () => {
        throw new Error('write failed');
      },
      removePath: async (targetPath: string) => {
        removedPaths.push(targetPath);
      },
    };

    await expect(
      defaultSqliteAdapter.open(new Uint8Array([1, 2, 3]), { fileAdapter })
    ).rejects.toThrow('write failed');

    expect(removedPaths).toEqual([tempDir]);
  });

  it('finalizes prepared statements in sqlite helpers', async () => {
    let finalized = 0;
    const statement: SqliteStatementAdapter = {
      all: async () => [],
      get: async () => undefined,
      run: async () => ({ lastInsertRowid: 1 }),
      finalize: async () => {
        finalized += 1;
      },
    };
    const db: SqliteDatabaseAdapter = {
      prepare: async () => statement,
      exec: async () => {},
      close: async () => {},
    };

    await sqliteAll(db, 'SELECT 1');
    await sqliteGet(db, 'SELECT 1');
    await sqliteRun(db, 'INSERT INTO t DEFAULT VALUES');

    expect(finalized).toBe(3);
  });

  it('finalizes prepared statements when a query throws', async () => {
    let finalized = 0;
    const statement: SqliteStatementAdapter = {
      all: async () => {
        throw new Error('query failed');
      },
      get: async () => undefined,
      run: async () => undefined,
      finalize: async () => {
        finalized += 1;
      },
    };
    const db: SqliteDatabaseAdapter = {
      prepare: async () => statement,
      exec: async () => {},
      close: async () => {},
    };

    await expect(sqliteAll(db, 'SELECT 1')).rejects.toThrow('query failed');
    expect(finalized).toBe(1);
  });
});
