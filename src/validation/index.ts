/**
 * Validation system for AAC processors
 * Provides consistent validation across all supported formats
 */

export {
  ValidationError,
  ValidationCheck,
  ValidationResult,
  ValidationOptions,
  ValidationRule,
  ValidationFailureError,
  buildValidationResultFromMessage,
} from './validationTypes';

export { BaseValidator } from './baseValidator';

// Individual format validators
export { ObfValidator } from './obfValidator';
export { GridsetValidator } from './gridsetValidator';
export { SnapValidator } from './snapValidator';
export { TouchChatValidator } from './touchChatValidator';
export { AstericsGridValidator } from './astericsValidator';
export { ExcelValidator } from './excelValidator';
export { OpmlValidator } from './opmlValidator';
export { DotValidator } from './dotValidator';
export { ApplePanelsValidator } from './applePanelsValidator';
export { ObfsetValidator } from './obfsetValidator';

/**
 * Main validator factory
 * Returns the appropriate validator for a given format
 */
import { ObfValidator } from './obfValidator';
import { GridsetValidator } from './gridsetValidator';
import { SnapValidator } from './snapValidator';
import { TouchChatValidator } from './touchChatValidator';
import { BaseValidator } from './baseValidator';
import { ValidationOptions, ValidationResult } from './validationTypes';
import { AstericsGridValidator } from './astericsValidator';
import { ExcelValidator } from './excelValidator';
import { OpmlValidator } from './opmlValidator';
import { DotValidator } from './dotValidator';
import { ApplePanelsValidator } from './applePanelsValidator';
import { ObfsetValidator } from './obfsetValidator';
import {
  defaultFileAdapter,
  FileAdapter,
  getBasename,
  isNodeRuntime,
  toUint8Array,
  type ProcessorInput,
} from '../utils/io';
import type { SqliteAdapter } from '../utils/sqlite';

export function getValidatorForFormat(
  format: string,
  options?: ValidationOptions
): BaseValidator | null {
  const normalizedFormat = format.toLowerCase().replace(/^\./, '');
  switch (normalizedFormat) {
    case 'obf':
    case 'obz':
      return new ObfValidator(options);
    case 'gridset':
    case 'gridsetx':
      return new GridsetValidator(options);
    case 'snap':
    case 'spb':
    case 'sps':
    case 'sub':
    case 'sub.zip':
      return new SnapValidator(options);
    case 'touchchat':
    case 'ce':
      return new TouchChatValidator(options);
    case 'asterics':
    case 'grd':
      return new AstericsGridValidator(options);
    case 'excel':
    case 'xlsx':
    case 'xls':
      return new ExcelValidator(options);
    case 'opml':
      return new OpmlValidator(options);
    case 'dot':
      return new DotValidator(options);
    case 'applepanels':
    case 'plist':
    case 'ascconfig':
      return new ApplePanelsValidator(options);
    case 'obfset':
      return new ObfsetValidator(options);
    default:
      return null;
  }
}

export function getValidatorForFile(
  filename: string,
  options?: ValidationOptions
): BaseValidator | null {
  const lowerFilename = filename.toLowerCase();
  const isSubZip = lowerFilename === 'sub.zip' || lowerFilename.endsWith('.sub.zip');
  const ext = isSubZip ? 'sub.zip' : lowerFilename.split('.').pop();
  if (!ext) return null;

  switch (ext) {
    case 'obf':
    case 'obz':
      return new ObfValidator(options);
    case 'gridset':
    case 'gridsetx':
      return new GridsetValidator(options);
    case 'spb':
    case 'sps':
    case 'sub.zip':
    case 'sub':
      return new SnapValidator(options);
    case 'ce':
      return new TouchChatValidator(options);
    case 'grd':
      return new AstericsGridValidator(options);
    case 'xlsx':
    case 'xls':
      return new ExcelValidator(options);
    case 'opml':
      return new OpmlValidator(options);
    case 'dot':
      return new DotValidator(options);
    case 'plist':
    case 'ascconfig':
      return new ApplePanelsValidator(options);
    case 'obfset':
      return new ObfsetValidator(options);
    default:
      return null;
  }
}

/**
 * Convenience helper to validate either a file path or a Buffer/Uint8Array.
 * When a file path is provided, any validator-specific validateFile() helper
 * will be used if available to access nested resources.
 */
export async function validateFileOrBuffer(
  filePathOrBuffer: ProcessorInput,
  fileAdapter?: FileAdapter,
  filenameHint?: string,
  sqliteAdapter?: SqliteAdapter
): Promise<ValidationResult> {
  const isPath = typeof filePathOrBuffer === 'string';
  const name = filenameHint || (isPath ? getBasename(filePathOrBuffer) : 'upload');
  const adapter = fileAdapter ?? defaultFileAdapter;
  const validator =
    getValidatorForFile(name, { fileAdapter: adapter, sqliteAdapter }) ||
    getValidatorForFormat(name, { fileAdapter: adapter, sqliteAdapter });

  if (!validator) {
    throw new Error(`No validator registered for ${name}`);
  }

  if (isPath) {
    if (!isNodeRuntime()) {
      throw new Error('File path validation is only supported in Node.js environments.');
    }
    const ctor = validator.constructor as typeof BaseValidator & {
      validateFile?: (
        filePath: string,
        fileAdapter?: FileAdapter,
        sqliteAdapter?: SqliteAdapter
      ) => Promise<ValidationResult>;
    };

    if (typeof ctor.validateFile === 'function') {
      return await ctor.validateFile(filePathOrBuffer, adapter, sqliteAdapter);
    }

    const buf = await adapter.readBinaryFromInput(filePathOrBuffer);
    const size = await adapter.getFileSize(filePathOrBuffer);
    return await validator.validate(buf, getBasename(filePathOrBuffer), size);
  }

  const buffer = toUint8Array(filePathOrBuffer);
  return await validator.validate(buffer, name, buffer.byteLength);
}
