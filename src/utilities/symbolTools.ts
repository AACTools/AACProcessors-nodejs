import { extractSymbolReferences } from '../processors/gridset/symbols';
import { defaultFileAdapter, FileAdapter } from '../utils/io';
import {
  closeSqliteDatabase,
  defaultSqliteAdapter,
  openSqliteDatabase,
  sqliteAll,
  sqliteGet,
  SqliteAdapter,
  SqliteOpenResult,
} from '../utils/sqlite';

// Dynamic imports for optional dependencies
type AdmZip = typeof import('adm-zip');
type XMLParser = typeof import('fast-xml-parser').XMLParser;

// --- Base Classes ---
export abstract class SymbolExtractor {
  abstract getSymbolReferences(
    filePath: string,
    fileAdapter?: FileAdapter,
    sqliteAdapter?: SqliteAdapter
  ): Promise<string[]>;
}

export abstract class SymbolResolver {
  protected symbolPath: string;
  protected dbPath: string;
  protected fileAdapter: FileAdapter;
  protected sqliteAdapter: SqliteAdapter;

  constructor(
    symbolPath: string,
    dbPath: string,
    fileAdapter: FileAdapter = defaultFileAdapter,
    sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
  ) {
    this.symbolPath = symbolPath;
    this.dbPath = dbPath;
    this.fileAdapter = fileAdapter;
    this.sqliteAdapter = sqliteAdapter;
  }

  abstract resolveSymbol(symbolRef: string): Promise<string | null>;
}

// --- Snap (Tobii Dynavox) ---
export class SnapSymbolExtractor extends SymbolExtractor {
  async getSymbolReferences(
    filePath: string,
    fileAdapter: FileAdapter = defaultFileAdapter,
    sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
  ): Promise<string[]> {
    let result: SqliteOpenResult | null = null;
    try {
      result = await openSqliteDatabase(filePath, { readonly: true, fileAdapter, sqliteAdapter });
      const rows = await sqliteAll<{ LibrarySymbolId: number }>(
        result.db,
        'SELECT DISTINCT LibrarySymbolId FROM Button WHERE LibrarySymbolId IS NOT NULL'
      );
      return rows.map((row) => String(row.LibrarySymbolId));
    } finally {
      if (result) {
        await closeSqliteDatabase(result);
      }
    }
  }
}

export class SnapSymbolResolver extends SymbolResolver {
  async resolveSymbol(symbolRef: string): Promise<string | null> {
    const { join, writeBinaryToPath } = this.fileAdapter;
    let result: SqliteOpenResult | null = null;
    let row: { ImageData: Buffer } | undefined;
    try {
      result = await openSqliteDatabase(this.dbPath, {
        readonly: true,
        fileAdapter: this.fileAdapter,
        sqliteAdapter: this.sqliteAdapter,
      });
      const query = 'SELECT ImageData FROM Symbol WHERE Id = ?';
      row = await sqliteGet<{ ImageData: Buffer }>(result.db, query, symbolRef);
    } finally {
      if (result) {
        await closeSqliteDatabase(result);
      }
    }
    if (!row) return null;

    const outPath = join(this.symbolPath, `${symbolRef}.png`);
    await writeBinaryToPath(outPath, row.ImageData);
    return outPath;
  }
}

// --- Grid 3 ---
let AdmZip: AdmZip | null = null;
let XMLParser: XMLParser | null = null;
try {
  // Dynamic requires for optional dependencies
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const admZipModule = require('adm-zip');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fxpModule = require('fast-xml-parser');
  AdmZip = admZipModule;
  XMLParser = fxpModule.XMLParser;
} catch {
  AdmZip = null;
  XMLParser = null;
}

export class Grid3SymbolExtractor extends SymbolExtractor {
  getSymbolReferences(filePath: string): Promise<string[]> {
    if (!AdmZip || !XMLParser) throw new Error('adm-zip or fast-xml-parser not installed');

    // Import GridsetProcessor dynamically to avoid circular dependencies
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { GridsetProcessor } = require('../processors/gridsetProcessor');
    const proc = new GridsetProcessor();
    const tree = proc.loadIntoTree(filePath);

    // Use the existing extractSymbolReferences function from gridset/symbols.ts
    return Promise.resolve(extractSymbolReferences(tree));
  }
}

export class Grid3SymbolResolver extends SymbolResolver {
  async resolveSymbol(symbolRef: string): Promise<string | null> {
    const { join, pathExists } = this.fileAdapter;
    // Implementation depends on Grid 3 symbol storage format
    const symbolPath = join(this.symbolPath, symbolRef);
    const exists = await pathExists(symbolPath);
    return exists ? symbolPath : null;
  }
}

// --- TouchChat ---
export class TouchChatSymbolExtractor extends SymbolExtractor {
  getSymbolReferences(_filePath: string): Promise<string[]> {
    // Implementation depends on TouchChat file format
    return Promise.resolve([]);
  }
}

export class TouchChatSymbolResolver extends SymbolResolver {
  async resolveSymbol(symbolRef: string): Promise<string | null> {
    const { join, pathExists } = this.fileAdapter;
    // Implementation depends on TouchChat symbol storage format
    const symbolPath = join(this.symbolPath, symbolRef);
    const exists = await pathExists(symbolPath);
    return exists ? symbolPath : null;
  }
}

// --- Simple fallback function for PCS-style lookup ---
export async function resolveSymbol(
  label: string,
  symbolDir: string,
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<string | null> {
  const { join, pathExists } = fileAdapter;
  const cleanLabel = label.toLowerCase().replace(/[^a-z0-9]/g, '');
  const exts = ['.png', '.jpg', '.svg'];

  for (const ext of exts) {
    const symbolPath = join(symbolDir, cleanLabel + ext);
    if (await pathExists(symbolPath)) {
      return symbolPath;
    }
  }

  return null;
}
