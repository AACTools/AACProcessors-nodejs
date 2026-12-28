import {
  AACTree,
  AACSemanticCategory,
  AACSemanticIntent,
  AACButton,
} from '../../core/treeStructure';
import { dotNetTicksToDate } from '../../utils/dotnetTicks';
import { defaultFileAdapter, extname, FileAdapter, ProcessorInput } from '../../utils/io';
import {
  closeSqliteDatabase,
  defaultSqliteAdapter,
  openSqliteDatabase,
  SqliteAdapter,
  SqliteOpenResult,
} from '../../utils/sqlite';

// Minimal Snap helpers (stubs) to align with processors/<engine>/helpers pattern
// NOTE: Snap files can store different types of image data in PageSetData:
// - PNG/JPEG binaries: Actual images that can be displayed
// - Vector graphics: Custom format (d7 cd c6 9a) requiring rendering engine
//
// We extract PNG/JPEG images but skip vector graphics (requires renderer).
// NOTE: Snap buttons currently do not populate resolvedImageEntry; these helpers
// therefore return empty collections until image resolution is implemented.

async function collectFiles(
  root: string,
  matcher: (fullPath: string) => boolean,
  maxDepth = 3,
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<string[]> {
  const { listDir, join, isDirectory } = fileAdapter;
  const results = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.depth > maxDepth) continue;

    let entries: string[];
    try {
      entries = await listDir(current.dir);
    } catch (_error) {
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(current.dir, entry);
      if (await isDirectory(entry)) {
        stack.push({ dir: fullPath, depth: current.depth + 1 });
      } else if (matcher(fullPath)) {
        results.add(fullPath);
      }
    }
  }

  return Array.from(results);
}

/**
 * Build a map of button IDs to resolved image entries for a specific page.
 * Mirrors the Grid helper for consumers that expect image reference data.
 */
export function getPageTokenImageMap(tree: AACTree, pageId: string): Map<string, string> {
  const map = new Map<string, string>();
  const page = tree.getPage(pageId);
  if (!page) return map;
  for (const btn of page.buttons) {
    if (btn.resolvedImageEntry) map.set(btn.id, String(btn.resolvedImageEntry));
  }
  return map;
}

/**
 * Collect all image entry paths referenced in a Snap tree.
 * Returns the set of symbol identifiers (e.g., "SYM:12345") that are referenced by buttons.
 */
export function getAllowedImageEntries(tree: AACTree): Set<string> {
  const out = new Set<string>();
  Object.values(tree.pages).forEach((page) => {
    page.buttons.forEach((btn: AACButton) => {
      // Extract image_id from parameters if it exists
      if (btn.parameters?.image_id && typeof btn.parameters.image_id === 'string') {
        out.add(btn.parameters.image_id);
      }
      // Also add resolvedImageEntry if it's a symbol identifier
      if (btn.resolvedImageEntry && typeof btn.resolvedImageEntry === 'string') {
        const entry = btn.resolvedImageEntry;
        if (entry.startsWith('SYM:')) {
          out.add(entry);
        }
      }
    });
  });
  return out;
}

/**
 * Read a binary asset from a Snap pageset.
 * @param dbOrFile Path to Snap .sps/.spb file or Buffer containing the file data
 * @param entryPath Symbol identifier (e.g., "SYM:12345")
 * @returns Image data buffer or null if not found
 */
export async function openImage(
  dbOrFile: ProcessorInput,
  entryPath: string,
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<Buffer | null> {
  let result: SqliteOpenResult | null = null;
  try {
    result = await openSqliteDatabase(dbOrFile, {
      readonly: true,
      fileAdapter,
      sqliteAdapter,
    });
    const db = result.db;

    // Query PageSetData for the symbol
    const row = (await (
      await db.prepare('SELECT Id, Identifier, Data FROM PageSetData WHERE Identifier = ?')
    ).get(entryPath)) as { Id: number; Identifier: string; Data: Buffer } | undefined;

    if (row && row.Data && row.Data.length > 0) {
      // Snap files can store different types of image data:
      // 1. PNG/JPEG binaries (actual images) - return as-is
      // 2. Vector graphics (custom format d7 cd c6 9a) - return but may not be displayable
      return row.Data;
    }

    return null;
  } catch (error) {
    console.warn(`[Snap helpers] Failed to open image ${entryPath}:`, error);
    return null;
  } finally {
    if (result) {
      await closeSqliteDatabase(result);
    }
  }
}

/**
 * Snap package path information
 */
export interface SnapPackagePath {
  packageName: string;
  packagePath: string;
}

export interface SnapUserInfo {
  userId: string;
  userPath: string;
  vocabPaths: string[];
}

export interface SnapUsageEntry {
  id: string;
  content: string;
  occurrences: Array<{
    timestamp: Date;
    modeling?: boolean;
    accessMethod?: number | null;
    type?: 'button' | 'action' | 'utterance' | 'note' | 'other';
    buttonId?: string | null;
    intent?: AACSemanticIntent | string;
    category?: AACSemanticCategory;
  }>;
  platform?: {
    label?: string;
    message?: string;
    buttonId?: string;
  };
}

/**
 * Find Tobii Communicator Snap package paths
 * Searches in %LOCALAPPDATA%\Packages for Snap-related packages
 * @param packageNamePattern Optional pattern to filter package names (default: 'TobiiDynavox')
 * @returns Array of Snap package path information
 */
export async function findSnapPackages(
  packageNamePattern = 'TobiiDynavox',
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<SnapPackagePath[]> {
  const { join, listDir, isDirectory, pathExists } = fileAdapter;
  const results: SnapPackagePath[] = [];

  // Only works on Windows
  if (process.platform !== 'win32') {
    return results;
  }

  try {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) {
      return results;
    }

    const packagesPath = join(localAppData, 'Packages');

    // Check if Packages directory exists
    if (!(await pathExists(packagesPath))) {
      return results;
    }

    // Enumerate packages
    const packages = await listDir(packagesPath);

    for (const packageDir of packages) {
      if (!(await isDirectory(packageDir))) continue;

      const packageName = packageDir;

      // Filter by pattern
      if (packageName.includes(packageNamePattern)) {
        results.push({
          packageName,
          packagePath: join(packagesPath, packageName),
        });
      }
    }
  } catch (_error) {
    // Silently fail if directory access fails
  }

  return results;
}

/**
 * Find the first Snap package path matching the pattern
 * Convenience method for when you expect only one Snap installation
 * @param packageNamePattern Optional pattern to filter package names (default: 'TobiiDynavox')
 * @returns Path to the first matching Snap package, or null if not found
 */
export async function findSnapPackagePath(
  packageNamePattern = 'TobiiDynavox',
  fileAdapter?: FileAdapter
): Promise<string | null> {
  const packages = await findSnapPackages(packageNamePattern, fileAdapter);
  return packages.length > 0 ? packages[0].packagePath : null;
}

/**
 * Find Snap user directories and their vocab files (.sps/.spb)
 * Typical path:
 * C:\Users\{username}\AppData\Roaming\Tobii Dynavox\Snap Scene\Users\{userId}\
 * @param packageNamePattern Optional package filter (default TobiiDynavox)
 * @returns Array of user info with vocab paths
 */
export async function findSnapUsers(
  packageNamePattern = 'TobiiDynavox',
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<SnapUserInfo[]> {
  const { join, listDir, isDirectory, pathExists } = fileAdapter;
  const results: SnapUserInfo[] = [];

  if (process.platform !== 'win32') {
    return results;
  }

  const packagePath = await findSnapPackagePath(packageNamePattern, fileAdapter);
  if (!packagePath) {
    return results;
  }

  const usersRoot = join(packagePath, 'LocalState', 'Users');
  if (!(await pathExists(usersRoot))) {
    return results;
  }

  const entries = await listDir(usersRoot);
  for (const entry of entries) {
    if (!(await isDirectory(entry))) continue;
    if (entry.toLowerCase().startsWith('swiftkey')) continue;

    const userPath = join(usersRoot, entry);
    const vocabPaths = await collectFiles(
      userPath,
      (full) => {
        const ext = extname(full).toLowerCase();
        return ext === '.sps' || ext === '.spb';
      },
      2,
      fileAdapter
    );

    results.push({
      userId: entry,
      userPath,
      vocabPaths,
    });
  }

  return results;
}

/**
 * Find vocab files for a specific Snap user (or all users)
 * @param userId Optional user identifier filter (case-sensitive directory name)
 * @param packageNamePattern Optional package filter
 * @returns Array of vocab file paths
 */
export async function findSnapUserVocabularies(
  userId?: string,
  packageNamePattern = 'TobiiDynavox',
  fileAdapter?: FileAdapter
): Promise<string[]> {
  const allUsers = await findSnapUsers(packageNamePattern, fileAdapter);
  const users = allUsers.filter((u) => !userId || u.userId === userId);
  return users.flatMap((u) => u.vocabPaths);
}

/**
 * Attempt to find history/analytics files for a Snap user by name
 * Currently searches for files containing "history" under the user directory
 * @param userId User identifier (directory name)
 * @param packageNamePattern Optional package filter
 * @returns Array of history file paths (may be empty if not found)
 */
export async function findSnapUserHistory(
  userId: string,
  packageNamePattern = 'TobiiDynavox',
  fileAdapter: FileAdapter = defaultFileAdapter
): Promise<string[]> {
  const { basename } = fileAdapter;
  const allUsers = await findSnapUsers(packageNamePattern, fileAdapter);
  const user = allUsers.find((u) => u.userId === userId);
  if (!user) return [];

  return await collectFiles(
    user.userPath,
    (full) => basename(full).toLowerCase().includes('history'),
    2,
    fileAdapter
  );
}

/**
 * Check whether TD Snap appears to be installed (Windows only)
 */
export function isSnapInstalled(packageNamePattern = 'TobiiDynavox'): boolean {
  if (process.platform !== 'win32') return false;
  return Boolean(findSnapPackagePath(packageNamePattern));
}

/**
 * Read Snap usage history from a pageset file (.sps/.spb)
 */
export async function readSnapUsage(
  pagesetPath: string,
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<SnapUsageEntry[]> {
  const { pathExists } = fileAdapter;
  if (!(await pathExists(pagesetPath))) return [];

  let result: SqliteOpenResult | null = null;
  try {
    result = await openSqliteDatabase(pagesetPath, {
      readonly: true,
      fileAdapter,
      sqliteAdapter,
    });
    const db = result.db;

    const tableCheck = (await (
      await db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ButtonUsage','Button')"
      )
    ).all()) as unknown[];
    if (tableCheck.length < 2) return [];

    const rows = (await (
      await db.prepare(
        `
      SELECT
        bu.ButtonUniqueId as ButtonId,
        bu.Timestamp as TickValue,
        bu.Modeling as Modeling,
        bu.AccessMethod as AccessMethod,
        b.Label as Label,
        b.Message as Message
      FROM ButtonUsage bu
      LEFT JOIN Button b ON bu.ButtonUniqueId = b.UniqueId
      WHERE bu.Timestamp IS NOT NULL
      ORDER BY bu.Timestamp ASC
    `
      )
    ).all()) as Array<{
      ButtonId?: string;
      TickValue?: number | bigint;
      Modeling?: number;
      AccessMethod?: number;
      Label?: string;
      Message?: string;
    }>;

    const events = new Map<string, SnapUsageEntry>();

    for (const row of rows) {
      const buttonId: string = row.ButtonId ?? 'unknown';
      const label = row.Label ?? undefined;
      const message = row.Message ?? undefined;
      const content = message || label || '';

      const entry =
        events.get(buttonId) ??
        ({
          id: `snap:${buttonId}`,
          content,
          occurrences: [],
          platform: {
            label,
            message,
            buttonId,
          },
        } as SnapUsageEntry);

      entry.occurrences.push({
        timestamp: dotNetTicksToDate(BigInt(row.TickValue ?? 0)),
        modeling: row.Modeling === 1,
        accessMethod: row.AccessMethod ?? null,
        type: 'button',
        buttonId: row.ButtonId,
        intent: AACSemanticIntent.SPEAK_TEXT,
        category: AACSemanticCategory.COMMUNICATION,
      });

      events.set(buttonId, entry);
    }

    return Array.from(events.values());
  } finally {
    if (result) {
      await closeSqliteDatabase(result);
    }
  }
}

/**
 * Read Snap usage history for a user (all pagesets)
 */
export async function readSnapUsageForUser(
  userId?: string,
  packageNamePattern = 'TobiiDynavox',
  fileAdapter: FileAdapter = defaultFileAdapter,
  sqliteAdapter: SqliteAdapter = defaultSqliteAdapter
): Promise<SnapUsageEntry[]> {
  const allUsers = await findSnapUsers(packageNamePattern, fileAdapter);
  const users = allUsers.filter((u) => !userId || u.userId === userId);
  const pagesets = users.flatMap((u) => u.vocabPaths);
  const usage = await Promise.all(
    pagesets.map(async (p) => await readSnapUsage(p, fileAdapter, sqliteAdapter))
  );
  return usage.flat();
}
