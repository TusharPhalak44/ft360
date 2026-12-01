import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  StorageDriver,
  StorageDriverDeleteParams,
  StorageDriverGetParams,
  StorageDriverPutParams,
  StorageObjectStream,
} from './storage-driver.interface';
import { validateStorageKey } from './storage-key.util';

export class LocalDiskStorageDriver implements StorageDriver {
  private readonly storageRoot: string;

  constructor(storageRoot: string = './storage') {
    this.storageRoot = path.resolve(storageRoot);
  }

  /**
   * Resolves and verifies canonical path containment within the local storage root.
   */
  private resolveSafePath(storageKey: string, tenantId: string): string {
    validateStorageKey(storageKey, tenantId);

    const resolved = path.resolve(this.storageRoot, storageKey);
    const expectedPrefix = this.storageRoot + path.sep;

    if (!resolved.startsWith(expectedPrefix)) {
      throw new Error(
        `Security violation: storage path "${resolved}" escapes root directory "${this.storageRoot}".`,
      );
    }

    return resolved;
  }

  async putObject(
    params: StorageDriverPutParams,
  ): Promise<{ storageKey: string; byteSize: number }> {
    const targetPath = this.resolveSafePath(params.storageKey, params.tenantId);
    const parentDir = path.dirname(targetPath);

    await fs.promises.mkdir(parentDir, { recursive: true });

    // Atomic write via temporary file in the same directory to support atomic rename across platforms.
    // Apply restrictive permissions (0o600: read/write strictly by owning process) to prevent umask exposure.
    const tmpPath = `${targetPath}.tmp.${randomUUID()}`;

    try {
      await fs.promises.writeFile(tmpPath, params.buffer, { mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          await fs.promises.chmod(tmpPath, 0o600);
        } catch {
          // Ignore if filesystem does not support chmod
        }
      }
      await fs.promises.rename(tmpPath, targetPath);
      return {
        storageKey: params.storageKey,
        byteSize: params.buffer.byteLength,
      };
    } catch (err) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch {
        // Silently ignore cleanup errors
      }
      throw err;
    }
  }

  async getObject(params: StorageDriverGetParams): Promise<StorageObjectStream | null> {
    const targetPath = this.resolveSafePath(params.storageKey, params.tenantId);

    try {
      const stat = await fs.promises.stat(targetPath);
      if (!stat.isFile()) {
        return null;
      }

      const stream = fs.createReadStream(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      let mimeType = 'application/octet-stream';
      if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.webp') mimeType = 'image/webp';
      else if (ext === '.jpeg' || ext === '.jpg') mimeType = 'image/jpeg';

      return {
        stream,
        contentLength: stat.size,
        mimeType,
        sha256Checksum: undefined,
        etag: undefined,
      };
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(params: StorageDriverDeleteParams): Promise<void> {
    const targetPath = this.resolveSafePath(params.storageKey, params.tenantId);

    try {
      await fs.promises.unlink(targetPath);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') {
        return; // Idempotent: already deleted
      }
      throw err;
    }
  }

  async objectExists(params: StorageDriverGetParams): Promise<boolean> {
    const targetPath = this.resolveSafePath(params.storageKey, params.tenantId);

    try {
      const stat = await fs.promises.stat(targetPath);
      return stat.isFile();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }
}
