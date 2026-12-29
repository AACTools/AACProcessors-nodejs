import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { getZipAdapter, type ZipAdapter } from '../../src/utils/zip';
import { defaultFileAdapter, type FileAdapter, type ProcessorInput } from '../../src/utils/io';
import { TouchChatProcessor } from '../../src/processors/touchchatProcessor';
import { SnapValidator } from '../../src/validation/snapValidator';
import { ObfValidator } from '../../src/validation/obfValidator';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('zip adapter (Node)', () => {
  it('reads entries from a zip buffer', async () => {
    const zip = new AdmZip();
    zip.addFile('foo.txt', Buffer.from('hello', 'utf8'));

    const buffer = zip.toBuffer();
    const adapter = await getZipAdapter(new Uint8Array(buffer));

    expect(adapter.listFiles()).toContain('foo.txt');
    const contents = await adapter.readFile('foo.txt');
    expect(Buffer.from(contents).toString('utf8')).toBe('hello');
  });

  it('reads entries from a zip file path', async () => {
    const tempDir = createTempDir('aac-zip-test-');
    const zipPath = path.join(tempDir, 'sample.zip');
    try {
      const zip = new AdmZip();
      zip.addFile('bar.txt', Buffer.from('world', 'utf8'));
      zip.writeZip(zipPath);

      const adapter = await getZipAdapter(zipPath);
      expect(adapter.listFiles()).toContain('bar.txt');
      const contents = await adapter.readFile('bar.txt');
      expect(Buffer.from(contents).toString('utf8')).toBe('world');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reads a zip file path through the configured fileAdapter', async () => {
    const tempDir = createTempDir('aac-zip-adapter-test-');
    const zipPath = path.join(tempDir, 'sample.zip');
    try {
      const zip = new AdmZip();
      zip.addFile('baz.txt', Buffer.from('custom', 'utf8'));
      zip.writeZip(zipPath);

      const readInputs: unknown[] = [];
      const customFileAdapter = {
        ...defaultFileAdapter,
        readBinaryFromInput: async (
          input: Parameters<typeof defaultFileAdapter.readBinaryFromInput>[0]
        ) => {
          readInputs.push(input);
          return await defaultFileAdapter.readBinaryFromInput(input);
        },
      };

      const adapter = await getZipAdapter(zipPath, customFileAdapter);
      expect(readInputs).toEqual([zipPath]);
      expect(adapter.listFiles()).toContain('baz.txt');
      const contents = await adapter.readFile('baz.txt');
      expect(Buffer.from(contents).toString('utf8')).toBe('custom');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes the configured fileAdapter to zipAdapter in TouchChat processTexts', async () => {
    const tempDir = createTempDir('aac-touchchat-zip-test-');
    const ceFile = path.join(__dirname, '../assets/excel/example.ce');
    const outputPath = path.join(tempDir, 'translated.ce');
    try {
      const readInputs: unknown[] = [];
      const customFileAdapter = {
        ...defaultFileAdapter,
        readBinaryFromInput: async (
          input: Parameters<typeof defaultFileAdapter.readBinaryFromInput>[0]
        ) => {
          readInputs.push(input);
          return await defaultFileAdapter.readBinaryFromInput(input);
        },
      };
      const processor = new TouchChatProcessor({ fileAdapter: customFileAdapter });

      await processor.processTexts(ceFile, new Map(), outputPath);

      expect(readInputs).toContain(ceFile);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses the configured zipAdapter in SnapValidator', async () => {
    const subZipFile = path.join(__dirname, '../assets/snap/example.sub.zip');
    const content = fs.readFileSync(subZipFile);
    let zipAdapterCalls = 0;
    const zipAdapter = async (
      input?: ProcessorInput,
      fileAdapter?: FileAdapter
    ): Promise<ZipAdapter> => {
      zipAdapterCalls += 1;
      return await getZipAdapter(input, fileAdapter);
    };

    const result = await new SnapValidator({ zipAdapter }).validate(
      content,
      'example.sub.zip',
      content.length
    );

    expect(result.format).toBe('snap');
    expect(result.valid).toBe(true);
    expect(zipAdapterCalls).toBe(1);
  });

  it('uses the configured zipAdapter in ObfValidator', async () => {
    const obzFile = path.join(__dirname, '../assets/obz/example.obz');
    const content = fs.readFileSync(obzFile);
    let zipAdapterCalls = 0;
    const zipAdapter = async (
      input?: ProcessorInput,
      fileAdapter?: FileAdapter
    ): Promise<ZipAdapter> => {
      zipAdapterCalls += 1;
      return await getZipAdapter(input, fileAdapter);
    };

    const result = await new ObfValidator({ zipAdapter }).validate(
      content,
      'example.obz',
      content.length
    );

    expect(result.format).toBe('obz');
    expect(result.valid).toBe(true);
    expect(zipAdapterCalls).toBe(1);
  });
});
