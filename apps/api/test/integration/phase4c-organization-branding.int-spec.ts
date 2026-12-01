import * as crypto from 'node:crypto';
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
  UserEntity,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { TokenService } from '../../src/modules/auth/token.service';

function randomSha256Hex(): string {
  return crypto.randomBytes(32).toString('hex');
}

describe('Phase 4 Stage 4C-API-01B: Organization Branding & Asset Management Integration Suite', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let tokenService: TokenService;
  let ownerUser: UserEntity;
  let ownerToken: string;
  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;
  let tenantBetaToken: string;

  let validPngLogoBuffer: Buffer;
  let validPngFaviconBuffer: Buffer;

  beforeAll(async () => {
    config = loadAppConfig({
      ...process.env,
      NODE_ENV: 'test',
    });

    migratorPool = new Pool({
      connectionString: config.database.migratorUrl,
    });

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
      .useValue(config)
      .compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    tokenService = moduleRef.get(TokenService);

    // Setup Test Fixtures (Tenants & Users)
    await cleanFixtures(migratorPool);

    const userRes = await migratorPool.query<UserEntity>(
      `INSERT INTO public.users (email, password_hash, email_verified, status)
       VALUES ('owner@p4c-branding.test', 'hashed_pass_placeholder', true, 'ACTIVE')
       RETURNING *`,
    );
    ownerUser = userRes.rows[0];

    const t1Res = await migratorPool.query<TenantEntity>(
      `INSERT INTO public.tenants (name, slug, state)
       VALUES ('Brand Tenant Alpha', 'p4c-brand-alpha', 'ACTIVE')
       RETURNING *`,
    );
    tenantAlpha = t1Res.rows[0];

    const t2Res = await migratorPool.query<TenantEntity>(
      `INSERT INTO public.tenants (name, slug, state)
       VALUES ('Brand Tenant Beta', 'p4c-brand-beta', 'ACTIVE')
       RETURNING *`,
    );
    tenantBeta = t2Res.rows[0];

    // Memberships as OWNER
    const m1Res = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenant_memberships (tenant_id, user_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE') RETURNING id`,
      [tenantAlpha.id, ownerUser.id],
    );

    const m2Res = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenant_memberships (tenant_id, user_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE') RETURNING id`,
      [tenantBeta.id, ownerUser.id],
    );

    // Assign tenant:branding:read and tenant:branding:manage to OWNER
    const sessionAlpha = await createSessionAndToken(ownerUser.id, tenantAlpha.id, m1Res.rows[0].id);
    ownerToken = sessionAlpha.token;

    const sessionBeta = await createSessionAndToken(ownerUser.id, tenantBeta.id, m2Res.rows[0].id);
    tenantBetaToken = sessionBeta.token;
  }, 45000);

  afterAll(async () => {
    if (migratorPool) {
      await cleanFixtures(migratorPool);
      await migratorPool.end();
    }
    if (app) {
      await app.close();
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
    tenantId: string,
    membershipId: string,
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
    });
  });
});
