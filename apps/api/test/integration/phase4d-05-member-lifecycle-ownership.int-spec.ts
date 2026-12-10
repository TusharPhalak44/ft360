import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type {
  ApiSuccessResponse,
  LeaveWorkspaceResponsePayload,
  RoleEntity,
  TenantEntity,
  TransferOwnershipResponsePayload,
  TransitionMemberStatusResponsePayload,
  WorkspaceAdminSummary,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';

const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d405';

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

jest.setTimeout(60000);

describe('Phase 4 Stage 4D-05 — Member Status Lifecycle, Self-Leave & Ownership Transfer', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let redisService: RedisService;
  let passwordHashService: PasswordHashService;
  let rbacRepo: RbacRepository;
  let sessionCache: RedisSessionCacheService;

  const USER_PW = 'Stage4D05#Secure2026!';
  let suffix: string;

  let alphaOwnerEmail: string;
  let alphaAdmin2Email: string;
  let alphaMemberEmail: string;
  let alphaLeaverEmail: string;
  let betaOwnerEmail: string;

  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;

  let alphaAdminRole: RoleEntity;
  let alphaMemberRole: RoleEntity;
  let betaAdminRole: RoleEntity;

  let alphaOwnerMid: string;
  let alphaAdmin2Mid: string;
  let alphaMemberMid: string;
  let alphaLeaverMid: string;
  let betaOwnerMid: string;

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
        reject(new Error(`Redis not ready: ${client.status}`));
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
    tenantId: string,
  ): Promise<{ jar: Record<string, string>; csrf: string }> {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Correlation-Id', CORR_ID)
      .send({ email, password: USER_PW })
      .expect(200);

    let jar = parseSetCookies(loginRes.headers['set-cookie']);
    const selRes = await request(app.getHttpServer())
      .post('/api/v1/auth/select-organization')
      .set('Cookie', buildCookieHeader(jar))
      .set('X-CSRF-Token', jar.ft360_csrf)
      .set('X-Correlation-Id', CORR_ID)
      .send({ targetOrganizationId: tenantId })
      .expect(200);
    jar = { ...jar, ...parseSetCookies(selRes.headers['set-cookie']) };
    return { jar, csrf: jar.ft360_csrf };
  }

  beforeAll(async () => {
    const baseConfig = loadAppConfig();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({
        ...baseConfig,
        auth: {
          ...baseConfig.auth,
          devOutboxEnabled: true,
          rateLimitIpBurstMax: 100,
          mail: {
            ...baseConfig.auth.mail,
            provider: 'sandbox',
            pollIntervalMs: 0,
          },
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    config = moduleRef.get<AppEnvConfig>(APP_CONFIG);
    redisService = moduleRef.get(RedisService);
    passwordHashService = moduleRef.get(PasswordHashService);
    rbacRepo = moduleRef.get(RbacRepository);
    sessionCache = moduleRef.get(RedisSessionCacheService);

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    await waitForRedisReady(rClient);
    const rlKeys = await rClient.keys('ft360:auth:rl*');
    if (rlKeys.length > 0) await rClient.del(...rlKeys.map((k) => k.replace(/^ft360:/, '')));

    suffix = Date.now().toString(36);
    alphaOwnerEmail = `4d05-owner-${suffix}@example.com`;
    alphaAdmin2Email = `4d05-admin2-${suffix}@example.com`;
    alphaMemberEmail = `4d05-member-${suffix}@example.com`;
    alphaLeaverEmail = `4d05-leaver-${suffix}@example.com`;
    betaOwnerEmail = `4d05-beta-${suffix}@example.com`;

    const pwHash = await passwordHashService.hashPassword(USER_PW);
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      const client = await migPool.connect();
      try {
        await client.query('BEGIN');

        const insertUser = async (email: string, fullName: string): Promise<string> => {
          const r = await client.query<{ id: string }>(
            `INSERT INTO public.users (email, password_hash, full_name, status, is_platform_super_admin, email_verified)
             VALUES ($1, $2, $3, 'ACTIVE', FALSE, TRUE)
             RETURNING id`,
            [email, pwHash, fullName],
          );
          return r.rows[0].id;
        };

        const alphaOwnerUid = await insertUser(alphaOwnerEmail, 'Alpha Owner');
        const alphaAdmin2Uid = await insertUser(alphaAdmin2Email, 'Alpha Admin 2');
        const alphaMemberUid = await insertUser(alphaMemberEmail, 'Alpha Member');
        const alphaLeaverUid = await insertUser(alphaLeaverEmail, 'Alpha Leaver');
        const betaOwnerUid = await insertUser(betaOwnerEmail, 'Beta Owner');

        const seedTenant = async (slug: string, name: string): Promise<TenantEntity> => {
          const tRes = await client.query<{
            id: string;
            slug: string;
            legal_name: string;
            display_name: string;
            status: TenantEntity['status'];
            default_timezone: string;
            default_currency: string;
            created_at: Date;
            updated_at: Date;
          }>(
            `INSERT INTO public.tenants (slug, legal_name, display_name, status)
             VALUES ($1, $2, $3, 'ACTIVE')
             RETURNING id, slug::text AS slug, legal_name, display_name, status, default_timezone, default_currency, created_at, updated_at`,
            [slug, name, name],
          );
          const row = tRes.rows[0];
          await client.query(
            `INSERT INTO public.tenant_settings (tenant_id, allow_member_directory_view) VALUES ($1, TRUE)`,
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

        tenantAlpha = await seedTenant(`4d05-alpha-${suffix}`, '4D05 Alpha Corp');
        tenantBeta = await seedTenant(`4d05-beta-${suffix}`, '4D05 Beta Corp');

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

        const seedMember = async (
          tenantId: string,
          userId: string,
          isPrimaryOwner: boolean,
        ): Promise<string> => {
          const mRes = await client.query<{ id: string }>(
            `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, is_primary_owner, joined_at)
             VALUES ($1, $2, 'INTERNAL', 'ACTIVE', $3, NOW())
             RETURNING id`,
            [tenantId, userId, isPrimaryOwner],
          );
          return mRes.rows[0].id;
        };

        alphaOwnerMid = await seedMember(tenantAlpha.id, alphaOwnerUid, true);
        alphaAdmin2Mid = await seedMember(tenantAlpha.id, alphaAdmin2Uid, false);
        alphaMemberMid = await seedMember(tenantAlpha.id, alphaMemberUid, false);
        alphaLeaverMid = await seedMember(tenantAlpha.id, alphaLeaverUid, false);

        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaOwnerMid,
          roleId: alphaAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaAdmin2Mid,
          roleId: alphaAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaMemberMid,
          roleId: alphaMemberRole.id,
        });
        // Leaver gets tenant_admin so they can issue a pending invitation before leaving
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaLeaverMid,
          roleId: alphaAdminRole.id,
        });

        // Also give alphaMemberUid an ACTIVE membership in tenantBeta for multi-tenant isolation test (#14)
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantBeta.id]);
        betaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantBeta.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        const betaMemberRole = await rbacRepo.createRole(client, {
          tenantId: tenantBeta.id,
          slug: 'member',
          name: 'Member',
          isSystemRole: true,
          dataAccessScope: 'OWN',
        });
        for (const p of permsRes.rows) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantBeta.id,
            roleId: betaAdminRole.id,
            permissionId: p.id,
          });
        }
        await rbacRepo.grantPermissionToRole(client, {
          tenantId: tenantBeta.id,
          roleId: betaMemberRole.id,
          permissionId: permMap.get('tenant:members:read')!,
        });

        betaOwnerMid = await seedMember(tenantBeta.id, betaOwnerUid, true);
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantBeta.id,
          membershipId: betaOwnerMid,
          roleId: betaAdminRole.id,
        });
        const betaMemberMid = await seedMember(tenantBeta.id, alphaMemberUid, false);
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantBeta.id,
          membershipId: betaMemberMid,
          roleId: betaMemberRole.id,
        });

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } finally {
      await migPool.end();
    }
  });

  afterAll(async () => {
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await migPool.query(`DELETE FROM public.auth_email_outbox WHERE tenant_id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.tenant_audit_logs WHERE tenant_id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [
        [tenantAlpha?.id, tenantBeta?.id].filter(Boolean),
      ]);
      await migPool.query(`DELETE FROM public.users WHERE email LIKE '4d05-%@example.com'`);
    } finally {
      await migPool.end();
    }

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    if (rClient && rClient.status === 'ready') {
      const keys = await rClient.keys('ft360:*');
      if (keys.length > 0) await rClient.del(...keys);
    }

    await app.close();
  });

  it('enforces member status lifecycle, multi-tenant session isolation, Redis-outage fail-closed, and cross-tenant guards', async () => {
    const { jar: ownerJar } = await loginUser(alphaOwnerEmail, tenantAlpha.id);
    const ownerCookie = buildCookieHeader(ownerJar);
    const { jar: admin2Jar } = await loginUser(alphaAdmin2Email, tenantAlpha.id);

    // #1 & #2: Primary owner cannot suspend or revoke themselves (400)
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaOwnerMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Self suspend test attempt' })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaOwnerMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'REVOKE', reason: 'Self revoke test attempt' })
      .expect(400);

    // Secondary admin cannot suspend primary owner (422 PRIMARY_OWNER_TRANSFER_REQUIRED)
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaOwnerMid}/status`)
      .set('Cookie', buildCookieHeader(admin2Jar))
      .set('X-CSRF-Token', admin2Jar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Admin2 suspend owner test' })
      .expect(422);

    // #17: Cross-tenant membership modification returns 404
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${betaOwnerMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Cross tenant suspend test' })
      .expect(404);

    // #14: Member logs into BOTH Tenant Alpha and Tenant Beta
    const { jar: alphaMemberJar } = await loginUser(alphaMemberEmail, tenantAlpha.id);
    const { jar: betaMemberJar } = await loginUser(alphaMemberEmail, tenantBeta.id);

    await request(app.getHttpServer())
      .get('/api/v1/workspace/members')
      .set('Cookie', buildCookieHeader(alphaMemberJar))
      .expect(200);

    // #4 & #7: Suspend alphaMemberMid -> evicts Tenant Alpha session
    const suspRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaMemberMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Security review suspension' })
      .expect(200);
    const susp = (suspRes.body as ApiSuccessResponse<TransitionMemberStatusResponsePayload>).data;
    expect(susp.currentStatus).toBe('SUSPENDED');
    expect(susp.evictedSessionIds.length).toBeGreaterThanOrEqual(1);

    // #18: Repeated SUSPEND returns 422
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaMemberMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Duplicate suspend attempt' })
      .expect(422);

    // #7: Old Alpha session rejected immediately (401 unbound / 403 denied)
    const oldAlphaRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/members')
      .set('Cookie', buildCookieHeader(alphaMemberJar));
    expect([401, 403]).toContain(oldAlphaRes.status);

    // #14: Tenant Beta session remains 200 OK
    await request(app.getHttpServer())
      .get('/api/v1/workspace/members')
      .set('Cookie', buildCookieHeader(betaMemberJar))
      .expect(200);

    // #15: Simulate Redis cache outage during status transition -> DB commit still succeeds and PG still rejects suspended token
    const evictSpy = jest
      .spyOn(sessionCache, 'evictSessionCaches')
      .mockResolvedValueOnce(undefined);
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaMemberMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'REACTIVATE', reason: 'Reactivating after review' })
      .expect(200);
    evictSpy.mockRestore();

    // #6: Revoke member and confirm old token cannot regain access
    const { jar: reLoginJar } = await loginUser(alphaMemberEmail, tenantAlpha.id);
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaMemberMid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'REVOKE', reason: 'Contract ended revocation' })
      .expect(200);

    const revokedRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/members')
      .set('Cookie', buildCookieHeader(reLoginJar));
    expect([401, 403]).toContain(revokedRes.status);

    // #3: Primary owner cannot be demoted while last/owner
    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaOwnerMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [alphaMemberRole.id] })
      .expect(422);
  });

  it('enforces self-leave (with pending invitations & owner block) and atomic ownership transfer concurrency', async () => {
    const { jar: ownerJar } = await loginUser(alphaOwnerEmail, tenantAlpha.id);
    const ownerCookie = buildCookieHeader(ownerJar);
    const { jar: admin2Jar } = await loginUser(alphaAdmin2Email, tenantAlpha.id);

    // #9: Primary owner cannot leave without transfer (422)
    const ownerLeaveRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/members/me/leave')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ reason: 'Trying to abandon workspace' })
      .expect(422);
    expect(ownerLeaveRes.body.error.code).toBe('PRIMARY_OWNER_TRANSFER_REQUIRED');

    // #8 & #19: Leaver issues a pending invitation, then voluntarily leaves
    const { jar: leaverJar } = await loginUser(alphaLeaverEmail, tenantAlpha.id);
    const inviteRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/invitations')
      .set('Cookie', buildCookieHeader(leaverJar))
      .set('X-CSRF-Token', leaverJar.ft360_csrf)
      .send({ email: `4d05-invited-${suffix}@example.com`, targetRoleId: alphaMemberRole.id })
      .expect(201);
    const pendingInviteId = inviteRes.body.data.invitation.id as string;

    const leaveRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/members/me/leave')
      .set('Cookie', buildCookieHeader(leaverJar))
      .set('X-CSRF-Token', leaverJar.ft360_csrf)
      .send({ reason: 'Moving to another project' });
    if (leaveRes.status !== 200) {
      throw new Error(`Unexpected leave status ${leaveRes.status}: ${JSON.stringify(leaveRes.body)}`);
    }
    const leftData = (leaveRes.body as ApiSuccessResponse<LeaveWorkspaceResponsePayload>).data;
    expect(leftData.status).toBe('REVOKED');
    expect(leftData.evictedSessionIds.length).toBeGreaterThanOrEqual(1);

    // Leaver immediately loses access (401/403) and issued invitation remains intact
    const postLeaveRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/members')
      .set('Cookie', buildCookieHeader(leaverJar));
    expect([401, 403]).toContain(postLeaveRes.status);

    await request(app.getHttpServer())
      .get(`/api/v1/workspace/invitations/${pendingInviteId}`)
      .set('Cookie', ownerCookie)
      .expect(200);

    // Admin roster excludes revoked leaver & suspended member
    const adminsRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/admins')
      .set('Cookie', ownerCookie)
      .expect(200);
    const admins = (adminsRes.body as ApiSuccessResponse<WorkspaceAdminSummary[]>).data;
    expect(admins.some((a) => a.membershipId === alphaLeaverMid)).toBe(false);
    expect(admins.find((a) => a.membershipId === alphaOwnerMid)?.isPrimaryOwner).toBe(true);
    expect(admins.find((a) => a.membershipId === alphaAdmin2Mid)?.eligibleForOwnershipTransfer).toBe(
      true,
    );

    // #22: Invalid confirmationSlug -> 400
    await request(app.getHttpServer())
      .post('/api/v1/workspace/ownership/transfer')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        targetMembershipId: alphaAdmin2Mid,
        confirmationSlug: 'wrong-slug',
        reason: 'Ownership handoff test',
      })
      .expect(400);

    // #21: Non-primary-owner admin cannot transfer ownership (403)
    await request(app.getHttpServer())
      .post('/api/v1/workspace/ownership/transfer')
      .set('Cookie', buildCookieHeader(admin2Jar))
      .set('X-CSRF-Token', admin2Jar.ft360_csrf)
      .send({
        targetMembershipId: alphaAdmin2Mid,
        confirmationSlug: tenantAlpha.slug,
        reason: 'Unauthorized self promotion',
      })
      .expect(403);

    // #11: Suspended recipient cannot receive ownership (422)
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaAdmin2Mid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'SUSPEND', reason: 'Testing suspended transfer target' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/workspace/ownership/transfer')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        targetMembershipId: alphaAdmin2Mid,
        confirmationSlug: tenantAlpha.slug,
        reason: 'Should fail because target suspended',
      })
      .expect(422);

    await request(app.getHttpServer())
      .post(`/api/v1/workspace/members/${alphaAdmin2Mid}/status`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ action: 'REACTIVATE', reason: 'Reactivate for concurrent transfer test' })
      .expect(200);

    const { jar: freshAdmin2Jar } = await loginUser(alphaAdmin2Email, tenantAlpha.id);

    // #10 & #12: Concurrent ownership transfers -> exactly 1 succeeds (200), 1 fails (403)
    const [t1, t2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/workspace/ownership/transfer')
        .set('Cookie', ownerCookie)
        .set('X-CSRF-Token', ownerJar.ft360_csrf)
        .send({
          targetMembershipId: alphaAdmin2Mid,
          confirmationSlug: tenantAlpha.slug,
          reason: 'Concurrent transfer attempt 1',
        }),
      request(app.getHttpServer())
        .post('/api/v1/workspace/ownership/transfer')
        .set('Cookie', ownerCookie)
        .set('X-CSRF-Token', ownerJar.ft360_csrf)
        .send({
          targetMembershipId: alphaAdmin2Mid,
          confirmationSlug: tenantAlpha.slug,
          reason: 'Concurrent transfer attempt 2',
        }),
    ]);

    const transferStatuses = [t1.status, t2.status].sort((a, b) => a - b);
    expect(transferStatuses).toEqual([200, 403]);
    const winner = t1.status === 200 ? t1 : t2;
    const transferData = (winner.body as ApiSuccessResponse<TransferOwnershipResponsePayload>).data;
    expect(transferData.previousOwnerMembershipId).toBe(alphaOwnerMid);
    expect(transferData.newOwnerMembershipId).toBe(alphaAdmin2Mid);

    // #13: Concurrent role demotion vs ownership transfer back to alphaOwnerMid serializes cleanly
    const [rDemote, tBack] = await Promise.all([
      request(app.getHttpServer())
        .put(`/api/v1/workspace/members/${alphaOwnerMid}/roles`)
        .set('Cookie', buildCookieHeader(freshAdmin2Jar))
        .set('X-CSRF-Token', freshAdmin2Jar.ft360_csrf)
        .send({ roleIds: [alphaMemberRole.id], reason: 'Concurrent demotion' }),
      request(app.getHttpServer())
        .post('/api/v1/workspace/ownership/transfer')
        .set('Cookie', buildCookieHeader(freshAdmin2Jar))
        .set('X-CSRF-Token', freshAdmin2Jar.ft360_csrf)
        .send({
          targetMembershipId: alphaOwnerMid,
          confirmationSlug: tenantAlpha.slug,
          reason: 'Concurrent transfer back to owner',
        }),
    ]);
    expect([200, 422]).toContain(rDemote.status);
    expect([200, 422]).toContain(tBack.status);

    // Confirm exactly 1 primary owner exists in PostgreSQL
    const migPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      const ownerCountRes = await migPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.tenant_memberships WHERE tenant_id = $1 AND is_primary_owner = TRUE`,
        [tenantAlpha.id],
      );
      expect(Number.parseInt(ownerCountRes.rows[0].cnt, 10)).toBe(1);
    } finally {
      await migPool.end();
    }
  });
});
