import * as browserEntry from '../src/index.browser';
import * as nodeEntry from '../src/index.node';
import { DotProcessor } from '../src/processors/dotProcessor';
import { GridsetProcessor } from '../src/processors/gridsetProcessor';
import { GotalkNowProcessor } from '../src/processors/gotalkNowProcessor';
import { SnapProcessor } from '../src/processors/snapProcessor';
import { TouchChatProcessor } from '../src/processors/touchchatProcessor';

describe('entrypoint exports', () => {
  it('browser entry resolves supported processors', () => {
    const dot = browserEntry.getProcessor('.dot');
    const grid = browserEntry.getProcessor('.gridset');
    const snap = browserEntry.getProcessor('.sps');
    const touch = browserEntry.getProcessor('.ce');

    expect(dot).toBeInstanceOf(DotProcessor);
    expect(grid).toBeInstanceOf(GridsetProcessor);
    expect(snap).toBeInstanceOf(SnapProcessor);
    expect(touch).toBeInstanceOf(TouchChatProcessor);

    const extensions = browserEntry.getSupportedExtensions();
    expect(browserEntry.isExtensionSupported('.dot')).toBe(true);
    expect(browserEntry.isExtensionSupported('.ce')).toBe(true);
    expect(extensions).toEqual(
      expect.arrayContaining(['.dot', '.gridset', '.sps', '.spb', '.ce', '.plist', '.grd'])
    );
    expect(() => browserEntry.getProcessor('.unknown')).toThrow();
  });

  it('node entry resolves supported processors', () => {
    const snap = nodeEntry.getProcessor('.sps');
    const touch = nodeEntry.getProcessor('.ce');
    const grid = nodeEntry.getProcessor('.gridsetx');

    expect(snap).toBeInstanceOf(SnapProcessor);
    expect(touch).toBeInstanceOf(TouchChatProcessor);
    expect(grid).toBeInstanceOf(GridsetProcessor);

    const extensions = nodeEntry.getSupportedExtensions();
    expect(nodeEntry.isExtensionSupported('.gridsetx')).toBe(true);
    expect(extensions).toEqual(
      expect.arrayContaining(['.gridsetx', '.sps', '.spb', '.ce', '.obf', '.obz'])
    );
    expect(() => nodeEntry.getProcessor('.unknown')).toThrow();
  });

  it('routes GoTalk NOW share exports by book suffix, not final extension', () => {
    // "MyBook.gotalk-book.zip" ends in .zip but must route to GotalkNow.
    const nodeProc = nodeEntry.getProcessor('MyBook.gotalk-book.zip');
    const browserProc = browserEntry.getProcessor('MyBook.gotalk-book.zip');
    expect(nodeProc).toBeInstanceOf(GotalkNowProcessor);
    expect(browserProc).toBeInstanceOf(GotalkNowProcessor);

    // Bare book suffix without an archive extension.
    expect(nodeEntry.getProcessor('MyBook.gotalk-book')).toBeInstanceOf(GotalkNowProcessor);

    // Declared in the supported-extensions list (upload filters).
    expect(nodeEntry.isExtensionSupported('.gotalk-book')).toBe(true);
    expect(browserEntry.isExtensionSupported('.gotalk-book')).toBe(true);

    // Plain .zip files stay unsupported (content sniffing is CLI-only).
    expect(() => nodeEntry.getProcessor('plain.zip')).toThrow();
  });

  it('exports SQLite adapter helpers from both entrypoints', () => {
    for (const entry of [nodeEntry, browserEntry]) {
      expect(entry.defaultSqliteAdapter).toBeDefined();
      expect(entry.defaultFileAdapter).toBeDefined();
      expect(typeof entry.openSqliteDatabase).toBe('function');
      expect(typeof entry.closeSqliteDatabase).toBe('function');
      expect(typeof entry.withSqliteTransaction).toBe('function');
      expect(typeof entry.sqliteAll).toBe('function');
      expect(typeof entry.sqliteGet).toBe('function');
      expect(typeof entry.sqliteRun).toBe('function');
      expect(typeof entry.sqliteExec).toBe('function');
    }
  });

  it('routes Snap .sub and .sub.zip archives with processor options', () => {
    const fileAdapter = nodeEntry.defaultFileAdapter;
    const sqliteAdapter = nodeEntry.defaultSqliteAdapter;
    const zipAdapter = async () => {
      throw new Error('zipAdapter should not be invoked during routing');
    };
    const options = { fileAdapter, sqliteAdapter, zipAdapter };

    for (const entry of [nodeEntry, browserEntry]) {
      for (const input of ['example.sub.zip', '.sub.zip', 'sub.zip', 'example.sub']) {
        const processor = entry.getProcessor(input, options);
        expect(processor).toBeInstanceOf(SnapProcessor);
        const processorOptions = (
          processor as unknown as {
            options: { fileAdapter: unknown; sqliteAdapter: unknown; zipAdapter: unknown };
          }
        ).options;
        expect(processorOptions.fileAdapter).toBe(fileAdapter);
        expect(processorOptions.sqliteAdapter).toBe(sqliteAdapter);
        expect(processorOptions.zipAdapter).toBe(zipAdapter);
      }
    }

    expect(nodeEntry.isExtensionSupported('.sub.zip')).toBe(true);
    expect(browserEntry.isExtensionSupported('.sub.zip')).toBe(true);
    expect(nodeEntry.isExtensionSupported('.sub')).toBe(true);
    expect(browserEntry.isExtensionSupported('.sub')).toBe(true);
    // Extension checks require the leading dot, matching getSupportedExtensions().
    expect(nodeEntry.isExtensionSupported('sub.zip')).toBe(false);
    expect(browserEntry.isExtensionSupported('sub.zip')).toBe(false);
  });
});
