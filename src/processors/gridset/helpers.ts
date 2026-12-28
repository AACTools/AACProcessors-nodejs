import { XMLBuilder } from 'fast-xml-parser';
import {
  AACTree,
  AACPage,
  AACButton,
  AACSemanticCategory,
  AACSemanticIntent,
} from '../../core/treeStructure';
import { dotNetTicksToDate } from '../../utils/dotnetTicks';
import { getZipEntriesFromAdapter, resolveGridsetPasswordFromEnv } from './password';
import {
  defaultFileAdapter,
  extname,
  FileAdapter,
  getNodeRequire,
  joinWin32,
  ProcessorInput,
} from '../../utils/io';
import { getZipAdapter, ZipAdapter } from '../../utils/zip';
import {
  closeSqliteDatabase,
  defaultSqliteAdapter,
  openSqliteDatabase,
  sqliteAll,
  SqliteAdapter,
  SqliteOpenResult,
} from '../../utils/sqlite';

function normalizeZipPath(p: string): string {
  const unified = p.replace(/\\/g, '/');
  try {
    return unified.normalize('NFC');
  } catch {
    return unified;
  }
}

/**
 * Build a map of button IDs to resolved image entry paths for a specific page.
 * Helpful when rewriting zip entry names or validating images referenced in a grid.
 */
export function getPageTokenImageMap(tree: AACTree, pageId: string): Map<string, string> {
  const map = new Map<string, string>();
  const page: AACPage | undefined = tree.getPage(pageId);
  if (!page) return map;
  for (const btn of page.buttons) {
    if (btn.resolvedImageEntry) {
      map.set(btn.id, normalizeZipPath(String(btn.resolvedImageEntry)));
    }
  }
  return map;
}

/**
 * Collect all image entries referenced across every page in a tree.
 * Returns normalized zip entry paths that should be preserved when pruning images.
 */
export function getAllowedImageEntries(tree: AACTree): Set<string> {
  const out = new Set<string>();
  Object.values(tree.pages).forEach((page) => {
    page.buttons.forEach((btn: AACButton) => {
      if (btn.resolvedImageEntry) out.add(normalizeZipPath(String(btn.resolvedImageEntry)));
    });
  });
  return out;
}

/**
 * Read an image entry from a gridset zip by path.
 * @param gridsetBuffer Gridset archive contents
 * @param entryPath Entry name inside the zip
 * @returns Image data buffer or null if not found
 */
export async function openImage(
  gridsetBuffer: Uint8Array,
  entryPath: string,
  password = resolveGridsetPasswordFromEnv(),
  fileAdapter: FileAdapter = defaultFileAdapter,
  zipAdapter?: (input?: ProcessorInput) => Promise<ZipAdapter>
): Promise<Uint8Array | null> {
  try {
    const zip = zipAdapter
      ? await zipAdapter(gridsetBuffer)
      : await getZipAdapter(gridsetBuffer, fileAdapter);
    const entries = getZipEntriesFromAdapter(zip, password);
    const want = normalizeZipPath(entryPath);
    const entry = entries.find((e) => normalizeZipPath(e.entryName) === want);
    if (!entry) return null;
    const data = await entry.getData();
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(data);
    }
    return data;
  } catch (_error) {
    return null;
  }
}

/**
 * Generate a random GUID for Grid3 elements
 * Grid3 uses GUIDs for grid identification
 * @returns A UUID v4-like string in the format xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
 */
export function generateGrid3Guid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Create Grid3 settings XML with start grid and common settings
 * @param startGrid - Name of the grid to start on
 * @param options - Optional settings (scan, hover, language, etc.)
 * @returns XML string for Settings.xml
 */
export function createSettingsXml(
  startGrid: string,
  options?: {
    scanEnabled?: boolean;
    scanTimeoutMs?: number;
    hoverEnabled?: boolean;
    hoverTimeoutMs?: number;
    mouseclickEnabled?: boolean;
    language?: string;
  }
): string {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    format: true,
    indentBy: '  ',
  });

  const settingsData = {
    GridSetSettings: {
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      StartGrid: startGrid,
      ScanEnabled: options?.scanEnabled?.toString() ?? 'false',
      ScanTimeoutMs: options?.scanTimeoutMs?.toString() ?? '2000',
      HoverEnabled: options?.hoverEnabled?.toString() ?? 'false',
      HoverTimeoutMs: options?.hoverTimeoutMs?.toString() ?? '1000',
      MouseclickEnabled: options?.mouseclickEnabled?.toString() ?? 'true',
      Language: options?.language ?? 'en-US',
    },
  };

  return builder.build(settingsData);
}

/**
 * Create Grid3 FileMap.xml content
 * @param grids - Array of grid configurations with name and path
 * @returns XML string for FileMap.xml
 */
export function createFileMapXml(
  grids: Array<{ name: string; path: string; dynamicFiles?: string[] }>
): string {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    format: true,
    indentBy: '  ',
  });

  const entries = grids.map((grid) => ({
    '@_StaticFile': grid.path,
    ...(grid.dynamicFiles && grid.dynamicFiles.length > 0
      ? { DynamicFiles: { File: grid.dynamicFiles } }
      : {}),
  }));

  const fileMapData = {
    FileMap: {
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      Entries: {
        Entry: entries,
      },
    },
  };

  return builder.build(fileMapData);
}

/**
 * Grid3 user data path information
 */
export interface Grid3UserPath {
  userName: string;
  langCode: string;
  basePath: string;
  historyDbPath: string;
}

export interface Grid3VocabularyPath {
  userName: string;
  gridsetPath: string;
}

export interface Grid3HistoryEntry {
  id: string;
  content: string;
  occurrences: Array<{
    timestamp: Date;
    latitude?: number | null;
    longitude?: number | null;
    type?: 'button' | 'action' | 'utterance' | 'note' | 'other';
    intent?: AACSemanticIntent | string;
    category?: AACSemanticCategory;
  }>;
  rawXml?: string;
}

/**
 * Get the Windows Common Documents folder path from registry
 * Falls back to default path if registry access fails
 * @returns Path to Common Documents folder
 */
export function getCommonDocumentsPath(): string {
  // Only works on Windows
  if (process.platform !== 'win32') {
    return '';
  }

  try {
    // Query registry for Common Documents path
    const child_process = getNodeRequire()('child_process') as typeof import('child_process');
    const command =
      'REG.EXE QUERY "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders" /V "Common Documents"';
    const output = child_process.execSync(command, {
      encoding: 'utf-8',
      windowsHide: true,
    });

    // Parse the output to extract the path
    const match = output.match(/Common Documents\s+REG_SZ\s+(.+)/);
    if (match && match[1]) {
      return match[1].trim();
    }
  } catch (_error) {
    // Registry access failed, fall back to default
  }

  // Default fallback path
  return 'C:\\Users\\Public\\Documents';
}

/**
 * Find all Grid3 user data paths
 * Searches for users and language codes in the Grid3 directory structure
 * C:\Users\Public\Documents\Smartbox\Grid 3\Users\{UserName}\{langCode}\Phrases\history.sqlite
 * Grid set/vocabulary archives live alongside users at:
 * C:\Users\Public\Documents\Smartbox\Grid 3\Users\{UserName}\Grid Sets\
 * @returns Array of Grid3 user path information
 */
export async function findGrid3UserPaths(
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<Grid3UserPath[]> {
  const { pathExists, listDir, isDirectory } = fileAdapter;
  const results: Grid3UserPath[] = [];

  // Only works on Windows
  if (process.platform !== 'win32') {
    return results;
  }

  try {
    const commonDocs = getCommonDocumentsPath();
    // Use Windows path joining so tests that mock a Windows platform stay consistent even on POSIX runners
    const grid3BasePath = joinWin32(commonDocs, 'Smartbox', 'Grid 3', 'Users');

    // Check if Grid3 Users directory exists
    if (!(await pathExists(grid3BasePath))) {
      return results;
    }

    // Enumerate users
    const users = await listDir(grid3BasePath);

    for (const userDir of users) {
      if (!(await isDirectory(userDir))) continue;

      const userName = userDir;
      const userPath = joinWin32(grid3BasePath, userName);

      // Enumerate language codes
      const langDirs = await listDir(userPath);

      for (const langDir of langDirs) {
        if (!(await isDirectory(langDir))) continue;

        const langCode = langDir;
        const basePath = joinWin32(userPath, langCode);
        const historyDbPath = joinWin32(basePath, 'Phrases', 'history.sqlite');

        // Only include if history database exists
        if (await pathExists(historyDbPath)) {
          results.push({
            userName,
            langCode,
            basePath,
            historyDbPath,
          });
        }
      }
    }
  } catch (_error) {
    // Silently fail if directory access fails
  }

  return results;
}

/**
 * Find all Grid3 history database paths
 * Convenience method that returns just the database file paths
 * @returns Array of paths to history.sqlite files
 */
export async function findGrid3HistoryDatabases(fileAdapter?: FileAdapter): Promise<string[]> {
  const userPaths = await findGrid3UserPaths(fileAdapter);
  return userPaths.map((userPath) => userPath.historyDbPath);
}

/**
 * Get Grid 3 users (alias of findGrid3UserPaths for clarity)
 */
export async function findGrid3Users(
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<Grid3UserPath[]> {
  return await findGrid3UserPaths(fileAdapter);
}

/**
 * Find Grid 3 gridset/vocabulary files for each user
 * @param userName Optional user filter; matches case-insensitively
 * @returns Array of user/gridset path pairs
 */
export async function findGrid3Vocabularies(
  userName?: string,
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<Grid3VocabularyPath[]> {
  const { pathExists, listDir, isDirectory } = fileAdapter;
  const results: Grid3VocabularyPath[] = [];

  if (process.platform !== 'win32') {
    return results;
  }

  const commonDocs = getCommonDocumentsPath();
  const grid3BasePath = joinWin32(commonDocs, 'Smartbox', 'Grid 3', 'Users');

  if (!(await pathExists(grid3BasePath))) {
    return results;
  }

  const normalizedUser = userName?.toLowerCase();
  const users = await listDir(grid3BasePath);

  for (const userDir of users) {
    if (!(await isDirectory(userDir))) continue;
    if (normalizedUser && userDir.toLowerCase() !== normalizedUser) continue;

    const userRoot = joinWin32(grid3BasePath, userDir);
    const gridSetsDir = joinWin32(userRoot, 'Grid Sets');
    if (!(await pathExists(gridSetsDir))) continue;

    const entries = await listDir(gridSetsDir);
    for (const entry of entries) {
      if (!(await pathExists(entry)) || (await isDirectory(entry))) continue;
      const ext = extname(entry).toLowerCase();
      if (ext === '.gridset' || ext === '.gridsetx' || ext === '.grd' || ext === '.grdl') {
        results.push({
          userName: userDir,
          gridsetPath: joinWin32(gridSetsDir, entry),
        });
      }
    }
  }

  return results;
}

/**
 * Find a specific user's Grid 3 history database
 * @param userName User name to search for (case-insensitive)
 * @param langCode Optional language code filter (case-insensitive)
 * @returns Path to history.sqlite or null if not found
 */
export async function findGrid3UserHistory(
  userName: string,
  langCode?: string,
  fileAdapter?: FileAdapter
): Promise<string | null> {
  if (!userName) return null;

  const normalizedUser = userName.toLowerCase();
  const normalizedLang = langCode?.toLowerCase();

  const userPaths = await findGrid3UserPaths(fileAdapter);
  const match = userPaths.find(
    (u) =>
      u.userName.toLowerCase() === normalizedUser &&
      (!normalizedLang || u.langCode.toLowerCase() === normalizedLang)
  );

  return match?.historyDbPath ?? null;
}

/**
 * Check whether Grid 3 appears to be installed (Windows only)
 */
export async function isGrid3Installed(
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<boolean> {
  const { pathExists } = fileAdapter;
  if (process.platform !== 'win32') return false;
  const commonDocs = getCommonDocumentsPath();
  if (!commonDocs) return false;
  const grid3BasePath = joinWin32(commonDocs, 'Smartbox', 'Grid 3', 'Users');
  return await pathExists(grid3BasePath);
}

function parseGrid3ContentXml(xmlContent: string): string {
  const regex = /<r>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/r>/gis;
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xmlContent)) !== null) {
    parts.push(match[1]);
  }
  if (parts.length > 0) {
    return parts.join('');
  }
  return xmlContent.replace(/<[^>]+>/g, '').trim();
}

/**
 * Read history events from a Grid 3 history.sqlite database.
 * @param historyDbPath Absolute path to the history database
 * @returns Parsed history entries grouped by phrase
 */
export async function readGrid3History(
  historyDbPath: string,
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<Grid3HistoryEntry[]> {
  const { pathExists } = fileAdapter;
  if (!(await pathExists(historyDbPath))) return [];

  let result: SqliteOpenResult | null = null;
  try {
    result = await openSqliteDatabase(historyDbPath, {
      readonly: true,
      fileAdapter,
      sqliteAdapter,
    });
    const db = result.db;
    const rows = await sqliteAll<{
      PhraseId: number;
      TextValue?: string;
      ContentXml?: string;
      TickValue?: number | bigint;
      Latitude?: number;
      Longitude?: number;
    }>(
      db,
      `
      SELECT p.Id as PhraseId,
             p.Text as TextValue,
             p.Content as ContentXml,
             ph.Timestamp as TickValue,
             ph.Latitude as Latitude,
             ph.Longitude as Longitude
      FROM PhraseHistory ph
      INNER JOIN Phrases p ON p.Id = ph.PhraseId
      WHERE ph.Timestamp <> 0
      ORDER BY ph.Timestamp ASC
    `
    );

    const events = new Map<number, Grid3HistoryEntry>();

    for (const row of rows) {
      const phraseId: number = row.PhraseId;
      const rawContentSource = [row.ContentXml, row.TextValue].find((candidate) => {
        if (candidate === null || candidate === undefined) return false;
        const asString = String(candidate);
        return asString.trim().length > 0;
      });
      if (rawContentSource === undefined) {
        continue; // Skip history rows with no usable text content
      }

      const rawContentText = String(rawContentSource);
      const contentText = parseGrid3ContentXml(rawContentText);
      const rawXml =
        typeof row.ContentXml === 'string' && row.ContentXml.trim().length > 0
          ? row.ContentXml
          : undefined;
      const entry =
        events.get(phraseId) ??
        ({
          id: `grid:${phraseId}`,
          content: contentText,
          occurrences: [],
          rawXml,
        } as Grid3HistoryEntry);

      entry.occurrences.push({
        timestamp: dotNetTicksToDate(BigInt(row.TickValue ?? 0)),
        latitude: row.Latitude ?? null,
        longitude: row.Longitude ?? null,
        type: 'utterance',
        intent: AACSemanticIntent.SPEAK_TEXT,
        category: AACSemanticCategory.COMMUNICATION,
      });

      events.set(phraseId, entry);
    }

    return Array.from(events.values());
  } finally {
    if (result) {
      await closeSqliteDatabase(result);
    }
  }
}

/**
 * Convenience wrapper to load history for a specific Grid 3 user/lang combination.
 * @param userName Grid 3 user name (case-insensitive)
 * @param langCode Optional language code to narrow selection (case-insensitive)
 * @returns History entries for that user/language, or empty array if none
 */
export async function readGrid3HistoryForUser(
  userName: string,
  langCode?: string,
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<Grid3HistoryEntry[]> {
  const dbPath = await findGrid3UserHistory(userName, langCode, fileAdapter);
  if (!dbPath) return [];
  return await readGrid3History(dbPath, fileAdapter, sqliteAdapter);
}

/**
 * Load all available Grid 3 histories on the machine.
 * @returns Combined history entries from every discovered history.sqlite
 */
export async function readAllGrid3History(
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<Grid3HistoryEntry[]> {
  const paths = await findGrid3HistoryDatabases(fileAdapter);
  const history = await Promise.all(
    paths.map(async (p) => await readGrid3History(p, fileAdapter, sqliteAdapter))
  );
  return history.flat();
}
