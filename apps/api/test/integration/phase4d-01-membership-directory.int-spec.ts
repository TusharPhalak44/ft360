import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type {
  ApiSuccessResponse,
  PlatformAuthOverviewPayload,
  RoleEntity,
  TenantEntity,
  TenantMemberDetailPayload,
  TenantMemberDirectoryPagePayload,
  WorkspaceBoundaryContextPayload,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, type AppEnvConfig } from '../../src/config/env.config';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { AuthRepository } from '../../src/modules/auth/auth.repository';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';

const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d401';

function parseSetCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const arr = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  const map: Record<string, string> = {};
  for (const raw of arr) {
    const first = raw.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return map;
}

function buildCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

describe('Phase 4 Stage 4D-01 — Membership Directory & Boundary Extraction Integration Suite', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let redisService: RedisService;
  let txManager: TenantTransactionManager;
  let authRepo: AuthRepository;
  let sessionCache: RedisSessionCacheService;
  let passwordHashService: PasswordHashService;
  let tokenService: TokenService;
  let membershipRepo: TenantMembershipRepository;
  let rbacRepo: RbacRepository;

  const USER_PW = 'Stage4D01#Secure2026!';

  let superAdminUserId: string;
  let superAdminEmail: string;
  let alphaAdminUserId: string;
  let alphaAdminEmail: string;
  let alphaMemberUserId: string;
  let alphaMemberEmail: string;
  let alphaLimitedUserId: string;
  let alphaLimitedEmail: string;
  let alphaSuspendedUserId: string;
  let alphaSuspendedEmail: string;
  let betaOwnerUserId: string;

  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;

  let alphaAdminMemberId: string;
  let alphaMemberId: string;
  let alphaLimitedMemberId: string;
  let alphaSuspendedMemberId: string;
  let betaOwnerMemberId: string;

  let alphaAdminRole: RoleEntity;
  let alphaMemberRole: RoleEntity;
  let alphaNoDirRole: RoleEntity;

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
        reject(new Error(`Redis client failed to reach ready state within 5s (current: ${client.status})`));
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

  async function loginUser(
    email: string,
    tenantId?: string,
  ): Promise<{ jar: Record<string, string>; csrf: string }> {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Correlation-Id', CORR_ID)
      .send({ email, password: USER_PW })
      .expect(200);

    let jar = parseSetCookies(loginRes.headers['set-cookie']);
    if (tenantId) {
      const selRes = await request(app.getHttpServer())
        .post('/api/v1/auth/select-organization')
        .set('Cookie', buildCookieHeader(jar))
        .set('X-CSRF-Token', jar.ft360_csrf)
        .set('X-Correlation-Id', CORR_ID)
        .send({ targetOrganizationId: tenantId })
        .expect(200);
      jar = { ...jar, ...parseSetCookies(selRes.headers['set-cookie']) };
    }
    return { jar, csrf: jar.ft360_csrf };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    config = moduleRef.get<AppEnvConfig>(APP_CONFIG);
    redisService = moduleRef.get(RedisService);
    txManager = moduleRef.get(TenantTransactionManager);
    authRepo = moduleRef.get(AuthRepository);
    sessionCache = moduleRef.get(RedisSessionCacheService);
    passwordHashService = moduleRef.get(PasswordHashService);
    tokenService = moduleRef.get(TokenService);
    membershipRepo = moduleRef.get(TenantMembershipRepository);
    rbacRepo = moduleRef.get(RbacRepository);

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    await waitForRedisReady(rClient);

    const suffix = Date.now().toString(36);
    const pwHash = await passwordHashService.hashPassword(USER_PW);

    const migPool = new Pool({
      connectionString: config.database.migratorUrl,
      max: 1,
    });

    try {
      const client = await migPool.connect();
      try {
        await client.query('BEGIN');

        const insertUser = async (
          email: string,
          fullName: string,
          isSuper = false,
          phone: string | null = null,
        ): Promise<string> => {
          const r = await client.query<{ id: string }>(
            `INSERT INTO public.users (email, password_hash, full_name, phone_e164, status, is_platform_super_admin, email_verified)
             VALUES ($1, $2, $3, $4, 'ACTIVE', $5, TRUE)
             RETURNING id`,
            [email, pwHash, fullName, phone, isSuper],
          );
          return r.rows[0].id;
        };

        superAdminEmail = `4d01-super-${suffix}@example.com`;
        alphaAdminEmail = `4d01-admin-${suffix}@example.com`;
        alphaMemberEmail = `4d01-member-${suffix}@example.com`;
        alphaLimitedEmail = `4d01-limited-${suffix}@example.com`;
        alphaSuspendedEmail = `4d01-suspended-${suffix}@example.com`;

        superAdminUserId = await insertUser(superAdminEmail, 'Stage 4D01 Super', true);
        alphaAdminUserId = await insertUser(alphaAdminEmail, 'Alice Admin', false, '+14155550101');
        alphaMemberUserId = await insertUser(alphaMemberEmail, 'Bob Member', false, '+14155550102');
        alphaLimitedUserId = await insertUser(alphaLimitedEmail, 'Cara Limited');
        alphaSuspendedUserId = await insertUser(alphaSuspendedEmail, 'Dan Suspended');
        betaOwnerUserId = await insertUser(`4d01-beta-${suffix}@example.com`, 'Eva Beta');

        const seedTenant = async (slug: string, name: string): Promise<TenantEntity> => {
          const tRes = await client.query<{
            id: string;
            slug: string;
            legal_name: string;
            display_name: string;
            status: TenantEntity['status'];
            default_timezone: string;
            default_currency: string;
            activated_at: Date | null;
            suspended_at: Date | null;
            created_at: Date;
            updated_at: Date;
          }>(
            `INSERT INTO public.tenants (slug, legal_name, display_name, status)
             VALUES ($1, $2, $3, 'ACTIVE')
             RETURNING id, slug::text AS slug, legal_name, display_name, status, default_timezone, default_currency, activated_at, suspended_at, created_at, updated_at`,
            [slug, name, name],
          );
          const row = tRes.rows[0];
          await client.query(
            `INSERT INTO public.tenant_settings (tenant_id, allow_member_directory_view) VALUES ($1, FALSE)`,
            [row.id],
          );
          return {
            id: row.id,
            slug: row.slug,
            legalName: row.legal_name,
            displayName: row.display_name,
            status: row.status,
            defaultTimezone: row.default_timezone,
            defaultCurrency: row.default_currency,
            activatedAt: null,
            suspendedAt: null,
            createdAt: row.created_at.toISOString(),
            updatedAt: row.updated_at.toISOString(),
          };
        };

        tenantAlpha = await seedTenant(`4d01-alpha-${suffix}`, '4D01 Alpha Corp');
        tenantBeta = await seedTenant(`4d01-beta-${suffix}`, '4D01 Beta Corp');

        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantAlpha.id]);
        alphaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        alphaMemberRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'member',
          name: 'Member',
          isSystemRole: true,
          dataAccessScope: 'OWN',
        });
        alphaNoDirRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'auditor_only',
          name: 'Auditor Only',
          isSystemRole: false,
          dataAccessScope: 'OWN',
        });

        const permsRes = await client.query<{ id: string; code: string }>(
          `SELECT id, code::text AS code FROM public.permissions WHERE scope_plane = 'TENANT'`,
        );
        const permMap = new Map(permsRes.rows.map((p) => [p.code, p.id]));
        for (const p of permsRes.rows) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantAlpha.id,
            roleId: alphaAdminRole.id,
            permissionId: p.id,
          });
        }
        await rbacRepo.grantPermissionToRole(client, {
          tenantId: tenantAlpha.id,
          roleId: alphaMemberRole.id,
          permissionId: permMap.get('tenant:members:read')!,
        });
        await rbacRepo.grantPermissionToRole(client, {
          tenantId: tenantAlpha.id,
          roleId: alphaNoDirRole.id,
          permissionId: permMap.get('tenant:organization:read')!,
        });

        const seedMember = async (
          tenantId: string,
          userId: string,
          opts: {
            status?: 'ACTIVE' | 'SUSPENDED';
            isPrimaryOwner?: boolean;
            jobTitle?: string;
            employeeCode?: string;
            reason?: string;
          } = {},
        ): Promise<string> => {
          const mRes = await client.query<{ id: string }>(
            `INSERT INTO public.tenant_memberships (
               tenant_id, user_id, membership_type, status, is_primary_owner, job_title, employee_code,
               joined_at, suspended_at, status_reason
             )
             VALUES (
               $1, $2, 'INTERNAL', $3::varchar(24), $4, $5, $6,
               NOW(),
               CASE WHEN $3::varchar(24) = 'SUSPENDED' THEN NOW() ELSE NULL END,
               $7
             )
             RETURNING id`,
            [
              tenantId,
              userId,
              opts.status ?? 'ACTIVE',
              opts.isPrimaryOwner ?? false,
              opts.jobTitle ?? null,
              opts.employeeCode ?? null,
              opts.reason ?? null,
            ],
          );
          return mRes.rows[0].id;
        };

        alphaAdminMemberId = await seedMember(tenantAlpha.id, alphaAdminUserId, {
          isPrimaryOwner: true,
          jobTitle: 'Founder',
          employeeCode: 'EMP-001',
        });
        alphaMemberId = await seedMember(tenantAlpha.id, alphaMemberUserId, {
          jobTitle: 'Backend Engineer',
          employeeCode: 'EMP-002',
        });
        alphaLimitedMemberId = await seedMember(tenantAlpha.id, alphaLimitedUserId, {
          jobTitle: 'Compliance Viewer',
          employeeCode: 'EMP-003',
        });
        alphaSuspendedMemberId = await seedMember(tenantAlpha.id, alphaSuspendedUserId, {
          status: 'SUSPENDED',
          jobTitle: 'Former Contractor',
          employeeCode: 'EMP-004',
          reason: 'Contract ended',
        });

        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaAdminMemberId,
          roleId: alphaAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaMemberId,
          roleId: alphaMemberRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaLimitedMemberId,
          roleId: alphaNoDirRole.id,
        });

        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantBeta.id]);
        const betaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantBeta.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        for (const p of permsRes.rows) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantBeta.id,
            roleId: betaAdminRole.id,
            permissionId: p.id,
          });
        }
        betaOwnerMemberId = await seedMember(tenantBeta.id, betaOwnerUserId, {
          isPrimaryOwner: true,
          jobTitle: 'Beta CEO',
          employeeCode: 'BETA-001',
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantBeta.id,
          membershipId: betaOwnerMemberId,
          roleId: betaAdminRole.id,
        });

        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } finally {
      await migPool.end();
    }

    // Touch references so unused variable checks stay clean if needed
    void txManager;
    void authRepo;
    void sessionCache;
    void tokenService;
    void membershipRepo;
    void alphaSuspendedUserId;
    void superAdminUserId;
  });

  afterAll(async () => {
    const migPool = new Pool({
      connectionString: config.database.migratorUrl,
      max: 1,
    });
    try {
      await migPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.users WHERE email LIKE '4d01-%@example.com'`);
    } finally {
      await migPool.end();
    }

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    if (rClient && rClient.status === 'ready') {
      const keys = await rClient.keys('ft360:*');
      if (keys.length > 0) {
        await rClient.del(...keys);
      }
    }

    await app.close();
  });

  describe('Task A — Extracted Boundary Controllers Regression', () => {
    it('serves workspace context, admin auth logs, and RBAC posture through WorkspaceBoundaryService', async () => {
      const { jar } = await loginUser(alphaAdminEmail, tenantAlpha.id);
      const cookie = buildCookieHeader(jar);

      const ctxRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/context')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', CORR_ID)
        .expect(200);

      const ctxBody = ctxRes.body as ApiSuccessResponse<WorkspaceBoundaryContextPayload>;
      expect(ctxBody.data.tenantId).toBe(tenantAlpha.id);
      expect(ctxBody.data.membershipId).toBe(alphaAdminMemberId);
      expect(ctxBody.data.organization.tenantSlug).toBe(tenantAlpha.slug);
      expect(ctxBody.data.isTenantAdmin).toBe(true);

      await request(app.getHttpServer())
        .get('/api/v1/workspace/admin/auth-logs?limit=10')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', CORR_ID)
        .expect(200);

      const postureRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/admin/rbac-posture')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', CORR_ID)
        .expect(200);
      expect(postureRes.body.data.tenantId).toBe(tenantAlpha.id);
      expect(postureRes.body.data.roleCount).toBeGreaterThanOrEqual(3);
    });

    it('serves platform auth overview and audit logs through PlatformBoundaryService', async () => {
      const { jar } = await loginUser(superAdminEmail);
      const cookie = buildCookieHeader(jar);

      const overviewRes = await request(app.getHttpServer())
        .get('/api/v1/platform/auth/overview')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', CORR_ID)
        .expect(200);

      const body = overviewRes.body as ApiSuccessResponse<PlatformAuthOverviewPayload>;
      expect(body.data.plane).toBe('PLATFORM_CONTROL_PLANE');
      expect(body.data.metrics.activeTenants).toBeGreaterThanOrEqual(2);

      await request(app.getHttpServer())
        .get('/api/v1/platform/audit/auth-logs?limit=10')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', CORR_ID)
        .expect(200);
    });
  });

  describe('Task B — Tenant Membership Directory APIs & Security Matrix', () => {
    it('rejects unauthenticated and tenant-unbound requests fail-closed', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .expect(401);

      const { jar } = await loginUser(alphaMemberEmail); // no select-organization
      await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .set('Cookie', buildCookieHeader(jar))
        .expect(401);
    });

    it('enforces tenant:members:read permission and untrusted tenant input rejection', async () => {
      const { jar } = await loginUser(alphaLimitedEmail, tenantAlpha.id);
      const cookie = buildCookieHeader(jar);

      const denied = await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .set('Cookie', cookie)
        .expect(403);
      expect(denied.body.error.code).toBe('INSUFFICIENT_TENANT_PERMISSIONS');

      const untrusted = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members?tenantId=${tenantBeta.id}`)
        .set('Cookie', cookie)
        .expect(400);
      expect(untrusted.body.error.code).toBe('UNTRUSTED_TENANT_INPUT_REJECTED');
    });

    it('lists all statuses, supports search/filter/cursor pagination, and returns admin detail', async () => {
      const { jar } = await loginUser(alphaAdminEmail, tenantAlpha.id);
      const cookie = buildCookieHeader(jar);

      // Page 1 (limit=2)
      const p1Res = await request(app.getHttpServer())
        .get('/api/v1/workspace/members?limit=2')
        .set('Cookie', cookie)
        .expect(200);
      const p1 = (p1Res.body as ApiSuccessResponse<TenantMemberDirectoryPagePayload>).data;
      expect(p1.items).toHaveLength(2);
      expect(p1.nextCursor).toBeTruthy();

      // Page 2
      const p2Res = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`)
        .set('Cookie', cookie)
        .expect(200);
      const p2 = (p2Res.body as ApiSuccessResponse<TenantMemberDirectoryPagePayload>).data;
      expect(p2.items).toHaveLength(2);

      const allIds = [...p1.items, ...p2.items].map((i) => i.membershipId);
      expect(new Set(allIds).size).toBe(4);
      expect(allIds).toEqual(
        expect.arrayContaining([
          alphaAdminMemberId,
          alphaMemberId,
          alphaLimitedMemberId,
          alphaSuspendedMemberId,
        ]),
      );

      // Search & status filters
      const searchRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/members?search=Contractor&status=SUSPENDED')
        .set('Cookie', cookie)
        .expect(200);
      const searchData = (searchRes.body as ApiSuccessResponse<TenantMemberDirectoryPagePayload>).data;
      expect(searchData.items).toHaveLength(1);
      expect(searchData.items[0].membershipId).toBe(alphaSuspendedMemberId);
      expect(searchData.items[0].employeeCode).toBe('EMP-004');
      expect(searchData.items[0].statusReason).toBe('Contract ended');

      // Invalid cursor rejected
      const badCursorRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/members?cursor=invalid-cursor')
        .set('Cookie', cookie)
        .expect(400);
      expect(badCursorRes.body.error.code).toBe('INVALID_CURSOR');

      // Empty results on unmatched search
      const emptyRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/members?search=nonexistent-zzz-user')
        .set('Cookie', cookie)
        .expect(200);
      expect(emptyRes.body.data).toEqual({ items: [], nextCursor: null });

      // Admin member detail
      const detailRes = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members/${alphaMemberId}`)
        .set('Cookie', cookie)
        .expect(200);
      const detail = (detailRes.body as ApiSuccessResponse<TenantMemberDetailPayload>).data;
      expect(detail.membershipId).toBe(alphaMemberId);
      expect(detail.phoneE164).toBe('+14155550102');
      expect(detail.employeeCode).toBe('EMP-002');
      expect(detail.effectivePermissions).toContain('tenant:members:read');

      // No sensitive fields leaked
      const rawJson = JSON.stringify(detailRes.body);
      expect(rawJson).not.toContain('password_hash');
      expect(rawJson).not.toContain('token_hash');

      // Cross-tenant membership detail returns 404 MEMBERSHIP_NOT_FOUND
      const crossTenantRes = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members/${betaOwnerMemberId}`)
        .set('Cookie', cookie)
        .expect(404);
      expect(crossTenantRes.body.error.code).toBe('MEMBERSHIP_NOT_FOUND');
    });

    it('enforces D4 allow_member_directory_view and non-manager field/status masking', async () => {
      const { jar } = await loginUser(alphaMemberEmail, tenantAlpha.id);
      const cookie = buildCookieHeader(jar);

      // With allow_member_directory_view = FALSE -> 403 MEMBER_DIRECTORY_RESTRICTED
      const restrictedList = await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .set('Cookie', cookie)
        .expect(403);
      expect(restrictedList.body.error.code).toBe('MEMBER_DIRECTORY_RESTRICTED');

      const restrictedDetail = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members/${alphaAdminMemberId}`)
        .set('Cookie', cookie)
        .expect(403);
      expect(restrictedDetail.body.error.code).toBe('MEMBER_DIRECTORY_RESTRICTED');

      // Enable allow_member_directory_view = TRUE
      const migPool = new Pool({
        connectionString: config.database.migratorUrl,
        max: 1,
      });
      try {
        await migPool.query(
          `UPDATE public.tenant_settings SET allow_member_directory_view = TRUE WHERE tenant_id = $1`,
          [tenantAlpha.id],
        );
      } finally {
        await migPool.end();
      }

      // Ordinary member sees ACTIVE members only, admin fields masked
      const openList = await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .set('Cookie', cookie)
        .expect(200);
      const openData = (openList.body as ApiSuccessResponse<TenantMemberDirectoryPagePayload>).data;
      expect(openData.items).toHaveLength(3);
      expect(openData.items.every((m) => m.status === 'ACTIVE')).toBe(true);
      expect(openData.items.every((m) => m.employeeCode === null)).toBe(true);

      // Requesting SUSPENDED as non-manager returns empty
      const suspendedAttempt = await request(app.getHttpServer())
        .get('/api/v1/workspace/members?status=SUSPENDED')
        .set('Cookie', cookie)
        .expect(200);
      expect(suspendedAttempt.body.data.items).toHaveLength(0);

      // Detail for ACTIVE member masks phoneE164, employeeCode, effectivePermissions
      const activeDetailRes = await request(app.getHttpServer())
        .get(`/api/v1/workspace/members/${alphaAdminMemberId}`)
        .set('Cookie', cookie)
        .expect(200);
      const activeDetail = (activeDetailRes.body as ApiSuccessResponse<TenantMemberDetailPayload>).data;
      expect(activeDetail.phoneE164).toBeNull();
      expect(activeDetail.employeeCode).toBeNull();
      expect(activeDetail.effectivePermissions).toEqual([]);

      // Detail for SUSPENDED member returns 404 for non-manager
      await request(app.getHttpServer())
        .get(`/api/v1/workspace/members/${alphaSuspendedMemberId}`)
        .set('Cookie', cookie)
        .expect(404);
    });

    it('rejects inactive (suspended) membership from binding tenant context or reading directory', async () => {
      const { jar } = await loginUser(alphaSuspendedEmail);
      const selRes = await request(app.getHttpServer())
        .post('/api/v1/auth/select-organization')
        .set('Cookie', buildCookieHeader(jar))
        .set('X-CSRF-Token', jar.ft360_csrf)
        .set('X-Correlation-Id', CORR_ID)
        .send({ targetOrganizationId: tenantAlpha.id });
      expect([403, 404]).toContain(selRes.status);

      await request(app.getHttpServer())
        .get('/api/v1/workspace/members')
        .set('Cookie', buildCookieHeader(jar))
        .expect(401);
    });
  });
});
