import type { Readable } from 'node:stream';

export const STORAGE_DRIVER = Symbol('STORAGE_DRIVER');

export interface StorageDriverPutParams {
  storageKey: string;
  buffer: Buffer;
  mimeType: string;
  tenantId: string;
  sha256Checksum?: string;
}

export interface StorageDriverGetParams {
  storageKey: string;
  tenantId: string;
}

export interface StorageDriverDeleteParams {
  storageKey: string;
  tenantId: string;
}

export interface StorageObjectStream {
  stream: Readable;
  contentLength: number;
  mimeType: string;
  sha256Checksum?: string;
  etag?: string;
}

export interface StorageDriver {
  putObject(params: StorageDriverPutParams): Promise<{ storageKey: string; byteSize: number }>;
  getObject(params: StorageDriverGetParams): Promise<StorageObjectStream | null>;
  deleteObject(params: StorageDriverDeleteParams): Promise<void>;
  objectExists(params: StorageDriverGetParams): Promise<boolean>;
}
