import fs from 'fs';
import os from 'os';
import path from 'path';
import { SnapProcessor } from '../../src/processors/snapProcessor';
import { TouchChatProcessor } from '../../src/processors/touchchatProcessor';
import { SnapValidator } from '../../src/validation/snapValidator';
import * as nodeEntry from '../../src/index.node';
import { getProcessor as getAnalyzeProcessor } from '../../src/core/analyze';
import { TouchChatValidator } from '../../src/validation/touchChatValidator';
import { openImage, readSnapUsage } from '../../src/processors/snap/helpers';
import { readGrid3History } from '../../src/processors/gridset/helpers';
import { TDSnapLexiconParser } from '../../src/utilities/analytics/morphology/tdsnapLexiconParser';
import { SnapSymbolExtractor, SnapSymbolResolver } from '../../src/utilities/symbolTools';
import {
  closeSqliteDatabase,
  defaultSqliteAdapter,
  openSqliteDatabase,
  sqliteAll,
  sqliteExec,
  sqliteGet,
  sqliteRun,
  withSqliteTransaction,
  type SqliteAdapter,
  type SqliteDatabaseAdapter,
  type SqliteStatementAdapter,
} from '../../src/utils/sqlite';
import { defaultFileAdapter, type FileAdapter } from '../../src/utils/io';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Wrap the default adapter so every operation returns a Promise.
 * This simulates an asynchronous engine such as Expo SQLite.
 */
function createAsyncRecordingAdapter(): {
  adapter: SqliteAdapter;
  opens: Array<{
    input: unknown;
    readonly?: boolean;
    fileMustExist?: boolean;
    fileAdapter?: FileAdapter;
  }>;
} {
  const opens: Array<{
    input: unknown;
    readonly?: boolean;
    fileMustExist?: boolean;
    fileAdapter?: FileAdapter;
  }> = [];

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
        fileAdapter: options?.fileAdapter,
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

  it('commits and rolls back withSqliteTransaction', async () => {
    const tempDir = createTempDir('aac-sqlite-tx-');
    const dbPath = path.join(tempDir, 'tx.sqlite');
    const openResult = await openSqliteDatabase(dbPath, { readonly: false });
    try {
      await sqliteExec(openResult.db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)');
      await withSqliteTransaction(openResult.db, async () => {
        await sqliteRun(openResult.db, 'INSERT INTO t (value) VALUES (?)', 'committed');
      });

      await expect(
        withSqliteTransaction(openResult.db, async () => {
          await sqliteRun(openResult.db, 'INSERT INTO t (value) VALUES (?)', 'rolled-back');
          throw new Error('rollback');
        })
      ).rejects.toThrow('rollback');

      const rows = await sqliteAll<{ value: string }>(
        openResult.db,
        'SELECT value FROM t ORDER BY id'
      );
      expect(rows.map((row) => row.value)).toEqual(['committed']);
    } finally {
      await closeSqliteDatabase(openResult);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('loads .sub.zip with custom fileAdapter and sqliteAdapter, including Uint8Array input', async () => {
    const { adapter, opens } = createAsyncRecordingAdapter();
    const readInputs: unknown[] = [];
    const fileAdapter = {
      ...defaultFileAdapter,
      readBinaryFromInput: async (
        input: Parameters<typeof defaultFileAdapter.readBinaryFromInput>[0]
      ) => {
        readInputs.push(input);
        return await defaultFileAdapter.readBinaryFromInput(input);
      },
    };
    const processor = new SnapProcessor(null, { fileAdapter, sqliteAdapter: adapter });

    const tree = await processor.loadIntoTree(subZipFile);
    expect(Object.keys(tree.pages).length).toBeGreaterThan(0);
    expect(readInputs).toContain(subZipFile);
    expect(opens.length).toBeGreaterThan(0);
    expect(opens[0].fileAdapter).toBe(fileAdapter);

    const before = opens.length;
    const bytes = new Uint8Array(fs.readFileSync(subZipFile));
    const treeFromBytes = await processor.loadIntoTree(bytes);
    expect(Object.keys(treeFromBytes.pages).length).toBeGreaterThan(0);
    expect(opens.length).toBeGreaterThan(before);
    expect(opens[opens.length - 1].fileAdapter).toBe(fileAdapter);
  });

  it('uses the adapter for Snap saveFromTree, saveModifiedTree, and processTexts', async () => {
    const tempDir = createTempDir('aac-snap-write-');
    try {
      const { adapter, opens } = createAsyncRecordingAdapter();
      const processor = new SnapProcessor(null, { sqliteAdapter: adapter });
      const tree = await processor.loadIntoTree(snapFile);

      const saveFromTreePath = path.join(tempDir, 'save-from-tree.spb');
      let before = opens.length;
      await processor.saveFromTree(tree, saveFromTreePath);
      expect(fs.existsSync(saveFromTreePath)).toBe(true);
      expect(opens.length).toBeGreaterThan(before);

      const page = Object.values(tree.pages).find((candidate) => candidate.buttons.length > 0);
      expect(page).toBeDefined();
      if (!page) return;
      const button = page.buttons[0];
      page.updateButton(button.id, { label: `${button.label} translated` });
      const saveModifiedPath = path.join(tempDir, 'save-modified.spb');
      before = opens.length;
      await processor.saveModifiedTree(snapFile, tree, saveModifiedPath);
      expect(fs.existsSync(saveModifiedPath)).toBe(true);
      expect(opens.length).toBeGreaterThan(before);

      const processTextsPath = path.join(tempDir, 'process-texts.spb');
      before = opens.length;
      await processor.processTexts(snapFile, new Map(), processTextsPath);
      expect(fs.existsSync(processTextsPath)).toBe(true);
      expect(opens.length).toBeGreaterThan(before);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes the adapter to openImage', async () => {
    const tempDir = createTempDir('aac-open-image-');
    const dbPath = path.join(tempDir, 'images.sps');
    try {
      const setup = await openSqliteDatabase(dbPath, { readonly: false });
      try {
        await sqliteExec(
          setup.db,
          'CREATE TABLE PageSetData (Id INTEGER PRIMARY KEY, Identifier TEXT, Data BLOB)'
        );
        await sqliteRun(
          setup.db,
          'INSERT INTO PageSetData (Id, Identifier, Data) VALUES (?, ?, ?)',
          1,
          'img-1',
          Buffer.from([1, 2, 3, 4])
        );
      } finally {
        await closeSqliteDatabase(setup);
      }

      const { adapter, opens } = createAsyncRecordingAdapter();
      const data = await openImage(dbPath, 'img-1', defaultFileAdapter, adapter);

      expect(data).toBeInstanceOf(Buffer);
      expect(Buffer.from(data as Buffer)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(opens.length).toBe(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes the adapter to readGrid3History', async () => {
    const tempDir = createTempDir('aac-grid3-history-');
    const dbPath = path.join(tempDir, 'history.sqlite');
    try {
      const setup = await openSqliteDatabase(dbPath, { readonly: false });
      try {
        await sqliteExec(
          setup.db,
          `
          CREATE TABLE Phrases (Id INTEGER PRIMARY KEY, Text TEXT, Content TEXT);
          CREATE TABLE PhraseHistory (
            PhraseId INTEGER,
            Timestamp BIGINT,
            Latitude REAL,
            Longitude REAL
          );
          `
        );
        await sqliteRun(
          setup.db,
          'INSERT INTO Phrases (Id, Text, Content) VALUES (?, ?, ?)',
          1,
          'hello',
          null
        );
        await sqliteRun(
          setup.db,
          'INSERT INTO PhraseHistory (PhraseId, Timestamp, Latitude, Longitude) VALUES (?, ?, ?, ?)',
          1,
          638000000000000000n,
          52.1,
          -1.2
        );
      } finally {
        await closeSqliteDatabase(setup);
      }

      const { adapter, opens } = createAsyncRecordingAdapter();
      const entries = await readGrid3History(dbPath, defaultFileAdapter, adapter);

      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('hello');
      expect(opens.length).toBe(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes adapters to TDSnapLexiconParser', async () => {
    const tempDir = createTempDir('aac-tdsnap-lexicon-');
    const dbPath = path.join(tempDir, 'Lexicon.db3');
    try {
      const setup = await openSqliteDatabase(dbPath, { readonly: false });
      try {
        await sqliteExec(
          setup.db,
          `
          CREATE TABLE PosSubclass (Id INTEGER PRIMARY KEY, Name TEXT);
          CREATE TABLE Word (Id INTEGER PRIMARY KEY, Text TEXT);
          CREATE TABLE Inflection (Id INTEGER PRIMARY KEY, LexemeId INTEGER, PosSubclassId INTEGER);
          CREATE TABLE Spelling (Id INTEGER PRIMARY KEY, WordId INTEGER, InflectionId INTEGER);
          INSERT INTO PosSubclass (Id, Name) VALUES (1, 'Verb');
          INSERT INTO Word (Id, Text) VALUES (1, 'go');
          INSERT INTO Word (Id, Text) VALUES (2, 'went');
          INSERT INTO Inflection (Id, LexemeId, PosSubclassId) VALUES (1, 1, 1);
          INSERT INTO Spelling (Id, WordId, InflectionId) VALUES (1, 1, 1);
          INSERT INTO Spelling (Id, WordId, InflectionId) VALUES (2, 2, 1);
          `
        );
      } finally {
        await closeSqliteDatabase(setup);
      }

      const { adapter, opens } = createAsyncRecordingAdapter();
      const parser = new TDSnapLexiconParser(defaultFileAdapter, adapter);
      const data = await parser.parseDb(dbPath, 'en_US');

      expect(data.locale).toBe('en_US');
      expect(data.words.get('go')?.forms).toEqual([{ tag: 'Verb', form: 'went' }]);
      expect(opens.length).toBe(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes the adapter to SnapSymbolExtractor and SnapSymbolResolver', async () => {
    const tempDir = createTempDir('aac-snap-symbols-');
    const dbPath = path.join(tempDir, 'symbols.spb');
    const symbolDir = path.join(tempDir, 'symbols');
    try {
      fs.mkdirSync(symbolDir);
      const setup = await openSqliteDatabase(dbPath, { readonly: false });
      try {
        await sqliteExec(setup.db, 'CREATE TABLE Symbol (Id TEXT PRIMARY KEY, ImageData BLOB)');
        await sqliteRun(
          setup.db,
          'INSERT INTO Symbol (Id, ImageData) VALUES (?, ?)',
          'sym-1',
          Buffer.from([137, 80, 78, 71])
        );
      } finally {
        await closeSqliteDatabase(setup);
      }

      const { adapter, opens } = createAsyncRecordingAdapter();
      const extractor = new SnapSymbolExtractor();
      const references = await extractor.getSymbolReferences(snapFile, defaultFileAdapter, adapter);
      expect(Array.isArray(references)).toBe(true);
      expect(opens.length).toBe(1);

      const resolver = new SnapSymbolResolver(symbolDir, dbPath, defaultFileAdapter, adapter);
      const resolved = await resolver.resolveSymbol('sym-1');
      expect(resolved).toBe(path.join(symbolDir, 'sym-1.png'));
      expect(fs.readFileSync(resolved as string)).toEqual(Buffer.from([137, 80, 78, 71]));
      expect(opens.length).toBe(2);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
