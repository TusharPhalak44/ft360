import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import {
  VALID_INDUSTRIES,
  VALID_ORGANIZATION_TYPES,
  type VerifiedTenantContext,
} from '@ft360/shared-types';
import { isForbiddenAuditSecretKey } from '../../src/common/audit-secret-key.util';
import {
  generateTenantStorageKey,
  LocalDiskStorageDriver,
  PlatformStorageService,
  validateTenantStorageKey,
} from '../../src/platform/storage';

const TENANT_A = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const TENANT_B = '0195f3a2-7c40-7b12-9a10-4e8d21b91999';
const ACTOR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';

const ctxA: VerifiedTenantContext = {
  tenantId: TENANT_A,
  actorUserId: ACTOR_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORR_ID,
};

const ctxB: VerifiedTenantContext = {
  tenantId: TENANT_B,
  actorUserId: ACTOR_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORR_ID,
};

describe('Phase 4 P1-02 — Shared Storage & Core Helper Decoupling Suite', () => {
  describe('1. Tenant-Scoped Storage Keys & Cross-Tenant Isolation', () => {
    it('generates and validates canonical tenant-scoped storage keys', () => {
      const key = generateTenantStorageKey(TENANT_A, 'attachments', 'invoice-001.pdf');
      expect(key).toBe(`tenants/${TENANT_A}/attachments/invoice-001.pdf`);
      expect(() => validateTenantStorageKey(key, TENANT_A, 'attachments')).not.toThrow();
    });

    it('rejects path traversal, invalid tenantId, cross-tenant keys, and namespace mismatch', () => {
      expect(() =>
        generateTenantStorageKey(TENANT_A, 'attachments', '../secret.txt'),
      ).toThrow(BadRequestException);
      expect(() =>
        generateTenantStorageKey('not-a-uuid', 'attachments', 'doc.pdf'),
      ).toThrow(BadRequestException);

      const keyA = generateTenantStorageKey(TENANT_A, 'attachments', 'doc.pdf');
      expect(() => validateTenantStorageKey(keyA, TENANT_B)).toThrow(BadRequestException);
      expect(() => validateTenantStorageKey(keyA, TENANT_A, 'exports')).toThrow(
        BadRequestException,
      );
      expect(() =>
        validateTenantStorageKey(`tenants/${TENANT_A}/attachments/..\\evil.pdf`, TENANT_A),
      ).toThrow(BadRequestException);
    });
  });

  describe('2. PlatformStorageService & LocalDiskStorageDriver', () => {
    let tempRoot: string;
    let driver: LocalDiskStorageDriver;
    let storageService: PlatformStorageService;

    beforeEach(async () => {
      tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ft360-p1-02-'));
      driver = new LocalDiskStorageDriver(tempRoot);
      storageService = new PlatformStorageService(driver);
    });

    afterEach(async () => {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    });

    it('stores, reads, checks existence, and deletes tenant objects with SHA-256 metadata', async () => {
      const payload = Buffer.from('tenant-scoped-pdf-bytes', 'utf8');
      const stored = await storageService.putTenantObject({
        ctx: ctxA,
        fileName: 'report-2026.pdf',
        buffer: payload,
        mimeType: 'application/pdf',
        policy: {
          namespace: 'reports',
          maxBytes: 1024,
          allowedMimeTypes: ['application/pdf'],
        },
      });

      expect(stored.storageKey).toBe(`tenants/${TENANT_A}/reports/report-2026.pdf`);
      expect(stored.byteSize).toBe(payload.byteLength);
      expect(stored.sha256Checksum).toMatch(/^[0-9a-f]{64}$/);

      expect(
        await storageService.tenantObjectExists(ctxA, stored.storageKey, 'reports'),
      ).toBe(true);

      const streamResult = await storageService.getTenantObject(ctxA, stored.storageKey, 'reports');
      expect(streamResult).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of streamResult!.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks)).toEqual(payload);

      // Cross-tenant read & delete fail closed
      await expect(
        storageService.getTenantObject(ctxB, stored.storageKey, 'reports'),
      ).rejects.toThrow(BadRequestException);
      await expect(
        storageService.deleteTenantObject(ctxB, stored.storageKey, 'reports'),
      ).rejects.toThrow(BadRequestException);

      await storageService.deleteTenantObject(ctxA, stored.storageKey, 'reports');
      expect(
        await storageService.tenantObjectExists(ctxA, stored.storageKey, 'reports'),
      ).toBe(false);
    });

    it('enforces MIME type, maxBytes, and verified tenant context policies', async () => {
      await expect(
        storageService.putTenantObject({
          ctx: ctxA,
          fileName: 'script.sh',
          buffer: Buffer.from('#!/bin/sh'),
          mimeType: 'application/x-sh',
          policy: {
            namespace: 'reports',
            allowedMimeTypes: ['application/pdf'],
          },
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        storageService.putTenantObject({
          ctx: ctxA,
          fileName: 'huge.pdf',
          buffer: Buffer.alloc(64, 1),
          mimeType: 'application/pdf',
          policy: {
            namespace: 'reports',
            maxBytes: 32,
          },
        }),
      ).rejects.toThrow(PayloadTooLargeException);

      await expect(
        storageService.putTenantObject({
          ctx: { ...ctxA, tenantId: 'invalid-uuid' },
          fileName: 'doc.pdf',
          buffer: Buffer.from('ok'),
          mimeType: 'application/pdf',
          policy: { namespace: 'reports' },
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('3. Decoupled Core Helpers & Shared Constants', () => {
    it('scrubs forbidden secret keys via common/audit-secret-key.util.ts', () => {
      expect(isForbiddenAuditSecretKey('password_hash')).toBe(true);
      expect(isForbiddenAuditSecretKey('csrfSecret')).toBe(true);
      expect(isForbiddenAuditSecretKey('tokenHash')).toBe(true);
      expect(isForbiddenAuditSecretKey('Authorization')).toBe(true);
      expect(isForbiddenAuditSecretKey('displayName')).toBe(false);
      expect(isForbiddenAuditSecretKey('jobTitle')).toBe(false);
    });

    it('exports VALID_ORGANIZATION_TYPES and VALID_INDUSTRIES from @ft360/shared-types', () => {
      expect(VALID_ORGANIZATION_TYPES).toContain('COMPANY');
      expect(VALID_INDUSTRIES).toContain('SAAS_TECHNOLOGY');
    });

    it('enforces architectural boundary imports across platform, tenant-audit, and organization modules', async () => {
      const apiSrc = path.resolve(__dirname, '../../src');
      const platformFiles = await fs.promises.readdir(path.join(apiSrc, 'platform/storage'));
      for (const file of platformFiles) {
        if (!file.endsWith('.ts')) continue;
        const content = await fs.promises.readFile(
          path.join(apiSrc, 'platform/storage', file),
          'utf8',
        );
        expect(content).not.toMatch(/from ['"].*\/modules\//);
      }

      const tenantAuditSvc = await fs.promises.readFile(
        path.join(apiSrc, 'modules/tenant-audit/tenant-audit.service.ts'),
        'utf8',
      );
      expect(tenantAuditSvc).not.toContain('../auth/auth-audit.service');

      const orgProfileDto = await fs.promises.readFile(
        path.join(apiSrc, 'modules/organization-profile/organization-profile.dto.ts'),
        'utf8',
      );
      expect(orgProfileDto).not.toContain('../tenant-registration/tenant-registration.dto');
    });
  });
});
