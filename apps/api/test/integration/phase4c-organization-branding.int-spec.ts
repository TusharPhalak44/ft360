import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import sharp from 'sharp';
import type {
  ApiSuccessResponse,
  TenantBrandingAssetPayload,
  TenantBrandingSettingsPayload,
  TenantEntity,
  TenantRegistrationResponsePayload,
  UserEntity,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { SqlMigrationRunner } from '../../src/database/migrations/migration-runner';
import { TokenService } from '../../src/modules/auth/token.service';

function randomSha256Hex(): string {
  return crypto.randomBytes(32).toString('hex');
}

describe('Phase 4 Stage 4C-API-01B: Organization Branding & Asset Management Integration Suite', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let tokenService: TokenService;
  let redisService: RedisService;
  let tempStorageRoot: string;

  let ownerUser: UserEntity;
  let ownerToken: string;
  let secondUser: UserEntity;
  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;
  let tenantBetaToken: string;

  let validPngLogoBuffer: Buffer;
  let validPngFaviconBuffer: Buffer;

  interface RedisTestClient {
    status: string;
    keys(pattern: string): Promise<string[]>;
    del(...keys: string[]): Promise<number>;
    once(event: string, listener: (...args: unknown[]) => void): void;
    removeListener(event: string, listener: (...args: unknown[]) => void): void;
  }

  async function waitForRedisReady(client: RedisTestClient): Promise<void> {
    if (client.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      if (client.status === 'ready') return resolve();
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Redis client failed to reach ready state within 5s (current status: ${client.status})`,
          ),
        );
      }, 5000);
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: unknown) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        clearTimeout(timer);
        client.removeListener('ready', onReady);
        client.removeListener('error', onError);
      };
      client.once('ready', onReady);
      client.once('error', onError);
    });
  }

  async function cleanRedisTestKeys(): Promise<void> {
    if (!redisService) return;
    const client = (redisService as unknown as { client: RedisTestClient }).client;
    if (!client || client.status === 'end' || client.status === 'close') return;
    if (client.status !== 'ready') {
      await waitForRedisReady(client);
    }
    const rlKeys = await client.keys('auth:rl_*');
    if (rlKeys.length > 0) {
      await client.del(...rlKeys);
    }
    if (tenantAlpha?.id) {
      const alphaKeys = await client.keys(`t:${tenantAlpha.id}:*`);
      if (alphaKeys.length > 0) {
        await client.del(...alphaKeys);
      }
    }
    if (tenantBeta?.id) {
      const betaKeys = await client.keys(`t:${tenantBeta.id}:*`);
      if (betaKeys.length > 0) {
        await client.del(...betaKeys);
      }
    }
  }

  beforeAll(async () => {
    config = loadAppConfig({
      ...process.env,
      NODE_ENV: 'test',
    });

    const runner = new SqlMigrationRunner(config.database.migratorUrl);
    try {
      await runner.migrateUp();
    } finally {
      await runner.close();
    }

    migratorPool = new Pool({
      connectionString: config.database.migratorUrl,
      max: 2,
    });

    tempStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft360-p4c-branding-'));

    validPngLogoBuffer = await sharp({
      create: {
        width: 128,
        height: 64,
        channels: 4,
        background: { r: 37, g: 99, b: 235, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    validPngFaviconBuffer = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 4,
        background: { r: 15, g: 23, b: 42, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({
        ...config,
        tenantSelfRegistrationEnabled: true,
        database: { ...config.database, poolMin: 1, poolMax: 6 },
        storage: {
          driver: 'local',
          localRoot: tempStorageRoot,
        },
        auth: {
          ...config.auth,
          argon2MemoryCostKiB: 19456,
          argon2TimeCost: 2,
          argon2Parallelism: 2,
          devOutboxEnabled: true,
          mail: {
            ...config.auth.mail,
            provider: 'sandbox',
            pollIntervalMs: 0,
          },
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    tokenService = moduleRef.get(TokenService);
    redisService = moduleRef.get(RedisService);
    await cleanRedisTestKeys();

    // Clean any leftover fixtures prior to seeding
    await cleanFixtures(migratorPool);

    // 1. Seed verified ACTIVE users matching canonical public.users schema (full_name required)
    const user1Res = await migratorPool.query<UserEntity>(
      `INSERT INTO public.users (
         email, password_hash, full_name, status, email_verified, created_at, updated_at
       )
       VALUES (
         'owner@p4c-branding.test',
         '$argon2id$v=19$m=19456,t=2,p=2$mockhash$mockhash',
         'Branding Owner Alpha',
         'ACTIVE',
         TRUE,
         NOW(),
         NOW()
       )
       RETURNING *`,
    );
    ownerUser = user1Res.rows[0];

    const user2Res = await migratorPool.query<UserEntity>(
      `INSERT INTO public.users (
         email, password_hash, full_name, status, email_verified, created_at, updated_at
       )
       VALUES (
         'owner2@p4c-branding.test',
         '$argon2id$v=19$m=19456,t=2,p=2$mockhash$mockhash',
         'Branding Owner Beta',
         'ACTIVE',
         TRUE,
         NOW(),
         NOW()
       )
       RETURNING *`,
    );
    secondUser = user2Res.rows[0];

    // 2. Provision Tenant Alpha via Registration API so roles, permissions (including tenant:branding:*),
    //    membership, and default settings are established identically to production
    const { token: regTokenAlpha } = await createSessionAndToken(ownerUser.id);
    const regResAlpha = await request(app.getHttpServer())
      .post('/api/v1/tenants/register')
      .set('Authorization', `Bearer ${regTokenAlpha}`)
      .send({
        displayName: 'Brand Tenant Alpha',
        legalName: 'Brand Tenant Alpha LLC',
        slug: 'p4c-brand-alpha',
        organizationType: 'COMPANY',
        industry: 'SAAS_TECHNOLOGY',
        countryCode: 'US',
        defaultTimezone: 'America/New_York',
        defaultCurrency: 'USD',
      })
      .expect(201);

    const regDataAlpha = (regResAlpha.body as ApiSuccessResponse<TenantRegistrationResponsePayload>)
      .data;
    tenantAlpha = regDataAlpha.tenant;

    const sessionAlpha = await createSessionAndToken(
      ownerUser.id,
      tenantAlpha.id,
      regDataAlpha.membership.id,
    );
    ownerToken = sessionAlpha.token;

    // 3. Provision Tenant Beta for strict cross-tenant isolation testing
    const { token: regTokenBeta } = await createSessionAndToken(secondUser.id);
    const regResBeta = await request(app.getHttpServer())
      .post('/api/v1/tenants/register')
      .set('Authorization', `Bearer ${regTokenBeta}`)
      .send({
        displayName: 'Brand Tenant Beta',
        legalName: 'Brand Tenant Beta LLC',
        slug: 'p4c-brand-beta',
        organizationType: 'COMPANY',
        industry: 'HEALTHCARE',
        countryCode: 'US',
        defaultTimezone: 'UTC',
        defaultCurrency: 'USD',
      })
      .expect(201);

    const regDataBeta = (regResBeta.body as ApiSuccessResponse<TenantRegistrationResponsePayload>)
      .data;
    tenantBeta = regDataBeta.tenant;

    const sessionBeta = await createSessionAndToken(
      secondUser.id,
      tenantBeta.id,
      regDataBeta.membership.id,
    );
    tenantBetaToken = sessionBeta.token;
  }, 45000);

  afterAll(async () => {
    try {
      await cleanRedisTestKeys();
      if (migratorPool) {
        await cleanFixtures(migratorPool);
      }
      if (app) {
        await app.close();
      }
      if (migratorPool) {
        await migratorPool.end();
      }
      if (tempStorageRoot && fs.existsSync(tempStorageRoot)) {
        fs.rmSync(tempStorageRoot, { recursive: true, force: true });
      }
    } catch {
      // Ignore teardown errors
    }
  });

  async function cleanFixtures(pool: Pool): Promise<void> {
    await pool.query(
      `DELETE FROM public.tenant_audit_logs
       WHERE tenant_id IN (
         SELECT id FROM public.tenants WHERE slug LIKE 'p4c-brand-%'
       )`,
    );
    await pool.query(
      `DELETE FROM public.auth_audit_logs
       WHERE metadata->>'slug' LIKE 'p4c-brand-%'
          OR actor_user_id IN (SELECT id FROM public.users WHERE email LIKE '%@p4c-branding.test')`,
    );
    await pool.query(
      `DELETE FROM public.tenant_branding_settings
       WHERE tenant_id IN (SELECT id FROM public.tenants WHERE slug LIKE 'p4c-brand-%')`,
    );
    await pool.query(
      `DELETE FROM public.tenant_branding_assets
       WHERE tenant_id IN (SELECT id FROM public.tenants WHERE slug LIKE 'p4c-brand-%')`,
    );
    await pool.query(`DELETE FROM public.tenants WHERE slug LIKE 'p4c-brand-%'`);
    await pool.query(`DELETE FROM public.users WHERE email LIKE '%@p4c-branding.test'`);
  }

  async function createSessionAndToken(
    userId: string,
    tenantId: string | null = null,
    membershipId: string | null = null,
  ): Promise<{ sessionId: string; token: string }> {
    const res = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.auth_sessions (
         user_id, active_tenant_id, active_membership_id, refresh_token_hash, csrf_secret_hash, created_at, idle_expires_at, expires_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, NOW(), NOW() + INTERVAL '1 hour', NOW() + INTERVAL '24 hours'
       ) RETURNING id`,
      [userId, tenantId, membershipId, randomSha256Hex(), randomSha256Hex()],
    );

    const sessionId = res.rows[0].id;
    const token = tokenService.signAccessToken({
      userId,
      sessionId,
      activeTenantId: tenantId,
      activeMembershipId: membershipId,
      isPlatformSuperAdmin: false,
    });
    return { sessionId, token };
  }

  describe('1. Asset Upload & Concurrent Deduplication (API #12)', () => {
    it('uploads a valid light logo and returns asset metadata', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'LOGO_LIGHT')
        .attach('file', validPngLogoBuffer, 'logo.png')
        .expect(201);

      const body = res.body as ApiSuccessResponse<TenantBrandingAssetPayload>;
      expect(body.success).toBe(true);
      expect(body.data.assetKind).toBe('LOGO_LIGHT');
      expect(body.data.widthPx).toBe(128);
      expect(body.data.heightPx).toBe(64);
      expect(body.data.sha256Checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(body.data.contentUrl).toContain('/api/v1/workspace/branding/assets/');
    });

    it('deduplicates identical asset upload for the same tenant without creating duplicate rows', async () => {
      const upload1 = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'LOGO_LIGHT')
        .attach('file', validPngLogoBuffer, 'logo_copy.png')
        .expect(201);

      const upload2 = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'LOGO_LIGHT')
        .attach('file', validPngLogoBuffer, 'logo_copy2.png')
        .expect(201);

      const asset1 = (upload1.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;
      const asset2 = (upload2.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;

      expect(asset1.id).toBe(asset2.id);
      expect(asset1.sha256Checksum).toBe(asset2.sha256Checksum);
    });

    it('does not deduplicate across different tenants (enforces strict isolation)', async () => {
      const uploadTenantA = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'FAVICON')
        .attach('file', validPngFaviconBuffer, 'favicon.png')
        .expect(201);

      const uploadTenantB = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${tenantBetaToken}`)
        .field('assetKind', 'FAVICON')
        .attach('file', validPngFaviconBuffer, 'favicon.png')
        .expect(201);

      const assetA = (uploadTenantA.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;
      const assetB = (uploadTenantB.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;

      expect(assetA.id).not.toBe(assetB.id);
      expect(assetA.tenantId).toBe(tenantAlpha.id);
      expect(assetB.tenantId).toBe(tenantBeta.id);
    });
  });

  describe('2. Asset Content Streaming & ETag Revalidation (API #13)', () => {
    let uploadedAsset: TenantBrandingAssetPayload;

    beforeAll(async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'FAVICON')
        .attach('file', validPngFaviconBuffer, 'fav.png')
        .expect(201);
      uploadedAsset = (res.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;
    });

    it('streams asset binary content with canonical security & caching headers', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/workspace/branding/assets/${uploadedAsset.id}/content`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['cache-control']).toBe('private, no-cache, must-revalidate');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['etag']).toBe(`W/"${uploadedAsset.sha256Checksum}"`);
      expect(res.body).toBeInstanceOf(Buffer);
    });

    it('returns 304 Not Modified when If-None-Match matches asset ETag', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/workspace/branding/assets/${uploadedAsset.id}/content`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('If-None-Match', `W/"${uploadedAsset.sha256Checksum}"`)
        .expect(304);
    });

    it('denies cross-tenant asset retrieval with 404 (RLS protection)', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/workspace/branding/assets/${uploadedAsset.id}/content`)
        .set('Authorization', `Bearer ${tenantBetaToken}`)
        .expect(404);
    });
  });

  describe('3. Branding Theme Settings Management (APIs #10, #11 & #14)', () => {
    let logoAsset: TenantBrandingAssetPayload;

    beforeAll(async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/workspace/branding/assets')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('assetKind', 'LOGO_LIGHT')
        .attach('file', validPngLogoBuffer, 'theme-logo.png')
        .expect(201);
      logoAsset = (res.body as ApiSuccessResponse<TenantBrandingAssetPayload>).data;
    });

    it('retrieves default branding when settings are uninitialized (API #10)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/workspace/branding')
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);

      const body = res.body as ApiSuccessResponse<TenantBrandingSettingsPayload>;
      expect(body.data.tenantId).toBe(tenantAlpha.id);
      expect(body.data.version).toBe(1);
      expect(body.data.primaryColorHex).toBe('#2563EB');
    });

    it('updates branding theme and links uploaded logo with version 1 (API #11)', async () => {
      const updateRes = await request(app.getHttpServer())
        .put('/api/v1/workspace/branding')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          brandDisplayName: 'Alpha Funnels',
          tagline: 'Scale faster',
          primaryColorHex: '#10B981',
          accentColorHex: '#1E293B',
          themeMode: 'DARK',
          logoLightAssetId: logoAsset.id,
          expectedVersion: 1,
        })
        .expect(200);

      const body = updateRes.body as ApiSuccessResponse<TenantBrandingSettingsPayload>;
      expect(body.data.brandDisplayName).toBe('Alpha Funnels');
      expect(body.data.primaryColorHex).toBe('#10B981');
      expect(body.data.logoLight).not.toBeNull();
      expect(body.data.logoLight!.id).toBe(logoAsset.id);
      expect(body.data.version).toBe(2);
    });

    it('rejects update with stale expectedVersion with 409 Conflict', async () => {
      await request(app.getHttpServer())
        .put('/api/v1/workspace/branding')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          primaryColorHex: '#3B82F6',
          accentColorHex: '#0F172A',
          themeMode: 'LIGHT',
          expectedVersion: 1, // Current is 2!
        })
        .expect(409);
    });

    it('soft-deletes an asset, unlinks it from branding settings, and emits audit event (API #14)', async () => {
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/workspace/branding/assets/${logoAsset.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);

      expect(delRes.body.data.deleted).toBe(true);

      // Verify asset is now unlinked in branding settings
      const getRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/branding')
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);

      const settings = (getRes.body as ApiSuccessResponse<TenantBrandingSettingsPayload>).data;
      expect(settings.logoLight).toBeNull();

      // Verify branding upload, update, and asset deletion audit events were persisted
      const auditRes = await migratorPool.query<{ event_type: string }>(
        `SELECT event_type
         FROM public.tenant_audit_logs
         WHERE tenant_id = $1::uuid
         ORDER BY created_at ASC`,
        [tenantAlpha.id],
      );
      const eventTypes = auditRes.rows.map((r) => r.event_type);
      expect(eventTypes).toContain('TENANT_BRANDING_ASSET_UPLOADED');
      expect(eventTypes).toContain('TENANT_BRANDING_UPDATED');
      expect(eventTypes).toContain('TENANT_BRANDING_ASSET_DELETED');
    });
  });
});
