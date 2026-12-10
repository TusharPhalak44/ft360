import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type {
  ApiSuccessResponse,
  PermissionEntity,
  RoleDetailPayload,
  RoleEntity,
  TenantEntity,
  TenantOnboardingStatePayload,
  UpdateMemberMetadataResponsePayload,
  UpdateMemberRolesResponsePayload,
} from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';

const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d404';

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

describe('Phase 4 Stage 4D-04 — Roles, Custom Permissions, Member Metadata & Onboarding Step 4', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let redisService: RedisService;
  let passwordHashService: PasswordHashService;
  let rbacRepo: RbacRepository;

  const USER_PW = 'Stage4D04#Secure2026!';
  let suffix: string;

  let alphaOwnerEmail: string;
  let alphaSecAdminEmail: string;
  let alphaMemberEmail: string;
  let alphaPartnerEmail: string;
  let betaOwnerEmail: string;

  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;

  let alphaAdminRole: RoleEntity;
  let alphaMemberRole: RoleEntity;
  let betaAdminRole: RoleEntity;

  let alphaOwnerMid: string;
  let alphaSecAdminMid: string;
  let alphaMemberMid: string;
  let alphaPartnerMid: string;

  let permMap: Map<string, string>;
  let platformPermId: string;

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

    const rClient = (redisService as unknown as { client: RedisTestClient }).client;
    await waitForRedisReady(rClient);
    const rlKeys = await rClient.keys('ft360:auth:rl*');
    if (rlKeys.length > 0) await rClient.del(...rlKeys.map((k) => k.replace(/^ft360:/, '')));

    suffix = Date.now().toString(36);
    alphaOwnerEmail = `4d04-owner-${suffix}@example.com`;
    alphaSecAdminEmail = `4d04-secadmin-${suffix}@example.com`;
    alphaMemberEmail = `4d04-member-${suffix}@example.com`;
    alphaPartnerEmail = `4d04-partner-${suffix}@example.com`;
    betaOwnerEmail = `4d04-beta-${suffix}@example.com`;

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
        const alphaSecAdminUid = await insertUser(alphaSecAdminEmail, 'Alpha Sec Admin');
        const alphaMemberUid = await insertUser(alphaMemberEmail, 'Alpha Member');
        const alphaPartnerUid = await insertUser(alphaPartnerEmail, 'Alpha Partner');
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
          await client.query(`INSERT INTO public.tenant_settings (tenant_id) VALUES ($1)`, [row.id]);
          await client.query(
            `INSERT INTO public.tenant_onboarding_states (
               tenant_id, onboarding_status, current_step,
               org_profile_completed_at, org_settings_completed_at, version
             )
             VALUES ($1, 'IN_PROGRESS', 'TEAM_INVITES', NOW(), NOW(), 1)`,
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

        tenantAlpha = await seedTenant(`4d04-alpha-${suffix}`, '4D04 Alpha Corp');
        tenantBeta = await seedTenant(`4d04-beta-${suffix}`, '4D04 Beta Corp');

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

        const permsRes = await client.query<{ id: string; code: string; scope_plane: string }>(
          `SELECT id, code::text AS code, scope_plane::text AS scope_plane FROM public.permissions`,
        );
        permMap = new Map(permsRes.rows.map((p) => [p.code, p.id]));
        platformPermId = permsRes.rows.find((p) => p.scope_plane === 'PLATFORM')!.id;

        const tenantPerms = permsRes.rows.filter((p) => p.scope_plane === 'TENANT');
        for (const p of tenantPerms) {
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

        // Secondary admin role has rbac:roles:manage + tenant:roles:assign, but NOT tenant:admins:manage or billing:read
        const secAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantAlpha.id,
          slug: 'hr_manager',
          name: 'HR Manager',
          isSystemRole: false,
          dataAccessScope: 'TENANT',
        });
        for (const code of ['rbac:roles:read', 'rbac:roles:manage', 'tenant:roles:assign', 'tenant:members:read']) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantAlpha.id,
            roleId: secAdminRole.id,
            permissionId: permMap.get(code)!,
          });
        }

        const seedMember = async (
          tenantId: string,
          userId: string,
          membershipType: 'INTERNAL' | 'PARTNER',
          isPrimaryOwner: boolean,
        ): Promise<string> => {
          const mRes = await client.query<{ id: string }>(
            `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, is_primary_owner, joined_at)
             VALUES ($1, $2, $3, 'ACTIVE', $4, NOW())
             RETURNING id`,
            [tenantId, userId, membershipType, isPrimaryOwner],
          );
          return mRes.rows[0].id;
        };

        alphaOwnerMid = await seedMember(tenantAlpha.id, alphaOwnerUid, 'INTERNAL', true);
        alphaSecAdminMid = await seedMember(tenantAlpha.id, alphaSecAdminUid, 'INTERNAL', false);
        alphaMemberMid = await seedMember(tenantAlpha.id, alphaMemberUid, 'INTERNAL', false);
        alphaPartnerMid = await seedMember(tenantAlpha.id, alphaPartnerUid, 'PARTNER', false);

        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaOwnerMid,
          roleId: alphaAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaSecAdminMid,
          roleId: secAdminRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaMemberMid,
          roleId: alphaMemberRole.id,
        });
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantAlpha.id,
          membershipId: alphaPartnerMid,
          roleId: alphaMemberRole.id,
        });

        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantBeta.id]);
        betaAdminRole = await rbacRepo.createRole(client, {
          tenantId: tenantBeta.id,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          isSystemRole: true,
          dataAccessScope: 'TENANT',
        });
        for (const p of tenantPerms) {
          await rbacRepo.grantPermissionToRole(client, {
            tenantId: tenantBeta.id,
            roleId: betaAdminRole.id,
            permissionId: p.id,
          });
        }
        const betaOwnerMid = await seedMember(tenantBeta.id, betaOwnerUid, 'INTERNAL', true);
        await rbacRepo.assignRoleToMembership(client, {
          tenantId: tenantBeta.id,
          membershipId: betaOwnerMid,
          roleId: betaAdminRole.id,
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
      await migPool.query(`DELETE FROM public.users WHERE email LIKE '4d04-%@example.com'`);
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

  it('manages custom roles, blocks system-role mutation, prevents privilege escalation, and enforces ROLE_IN_USE & cross-tenant isolation', async () => {
    const { jar: ownerJar } = await loginUser(alphaOwnerEmail, tenantAlpha.id);
    const ownerCookie = buildCookieHeader(ownerJar);

    // 1. Assignable permissions omit PLATFORM
    const permsRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/permissions')
      .set('Cookie', ownerCookie)
      .expect(200);
    const perms = (permsRes.body as ApiSuccessResponse<PermissionEntity[]>).data;
    expect(perms.some((p) => p.scopePlane === 'PLATFORM')).toBe(false);
    expect(perms.some((p) => p.code === 'rbac:roles:manage')).toBe(true);

    // 2. Reject PLATFORM permission on custom role creation
    await request(app.getHttpServer())
      .post('/api/v1/workspace/roles')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        slug: 'platform_escalator',
        name: 'Platform Escalator',
        permissionIds: [platformPermId],
      })
      .expect(422);

    // 3. Secondary admin cannot grant permission they do not hold (GRANT_SUBSET_VIOLATION)
    const { jar: secJar } = await loginUser(alphaSecAdminEmail, tenantAlpha.id);
    const grantSubsetRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/roles')
      .set('Cookie', buildCookieHeader(secJar))
      .set('X-CSRF-Token', secJar.ft360_csrf)
      .send({
        slug: 'escalated_inviter',
        name: 'Escalated Inviter',
        permissionIds: [permMap.get('tenant:invitations:manage')!],
      })
      .expect(403);
    expect(grantSubsetRes.body.error.code).toBe('GRANT_SUBSET_VIOLATION');

    // 4. Owner creates custom role
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/roles')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        slug: 'directory_auditor',
        name: 'Directory Auditor',
        dataAccessScope: 'TEAM',
        permissionIds: [permMap.get('tenant:members:read')!],
      })
      .expect(201);
    const createdRole = (createRes.body as ApiSuccessResponse<RoleDetailPayload>).data;
    expect(createdRole.slug).toBe('directory_auditor');
    expect(createdRole.permissions.map((p) => p.code)).toEqual(['tenant:members:read']);

    // 5. System roles are immutable
    await request(app.getHttpServer())
      .patch(`/api/v1/workspace/roles/${alphaAdminRole.id}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ name: 'Renamed Admin' })
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/api/v1/workspace/roles/${alphaMemberRole.id}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .expect(403);

    // 6. Cross-tenant role access returns 404
    const { jar: betaJar } = await loginUser(betaOwnerEmail, tenantBeta.id);
    await request(app.getHttpServer())
      .get(`/api/v1/workspace/roles/${createdRole.id}`)
      .set('Cookie', buildCookieHeader(betaJar))
      .expect(404);

    // 7. Assign custom role to member, verify ROLE_IN_USE blocks delete, then unassign and delete
    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaMemberMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [createdRole.id], reason: 'Assign auditor role' })
      .expect(200);

    const roleInUseRes = await request(app.getHttpServer())
      .delete(`/api/v1/workspace/roles/${createdRole.id}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .expect(409);
    expect(roleInUseRes.body.error.code).toBe('ROLE_IN_USE');

    // Update custom role definition
    const patchRoleRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspace/roles/${createdRole.id}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        name: 'Senior Directory Auditor',
        permissionIds: [permMap.get('tenant:members:read')!, permMap.get('rbac:roles:read')!],
      })
      .expect(200);
    expect((patchRoleRes.body as ApiSuccessResponse<RoleDetailPayload>).data.permissions).toHaveLength(2);

    // Restore member role and delete unused custom role
    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaMemberMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [alphaMemberRole.id] })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/workspace/roles/${createdRole.id}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .expect(200);
  });

  it('enforces member role assignment protections and member metadata PATCH security & audit', async () => {
    const { jar: ownerJar } = await loginUser(alphaOwnerEmail, tenantAlpha.id);
    const ownerCookie = buildCookieHeader(ownerJar);
    const { jar: secJar } = await loginUser(alphaSecAdminEmail, tenantAlpha.id);
    const { jar: memberJar } = await loginUser(alphaMemberEmail, tenantAlpha.id);

    // 1. Member without tenant:members:manage cannot PATCH metadata (403)
    await request(app.getHttpServer())
      .patch(`/api/v1/workspace/members/${alphaMemberMid}`)
      .set('Cookie', buildCookieHeader(memberJar))
      .set('X-CSRF-Token', memberJar.ft360_csrf)
      .send({ jobTitle: 'Self Promoted' })
      .expect(403);

    // 2. Protected fields (isPrimaryOwner / status / tenantId) rejected by ValidationPipe (400)
    await request(app.getHttpServer())
      .patch(`/api/v1/workspace/members/${alphaMemberMid}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ jobTitle: 'Engineer', isPrimaryOwner: true })
      .expect(400);

    // 3. Valid metadata PATCH succeeds and writes TENANT_MEMBER_UPDATED audit
    const patchRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspace/members/${alphaMemberMid}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ jobTitle: 'Lead Analyst', employeeCode: `EMP-${suffix}`, reason: 'Org update' })
      .expect(200);
    const patched = (patchRes.body as ApiSuccessResponse<UpdateMemberMetadataResponsePayload>).data;
    expect(patched.membership.jobTitle).toBe('Lead Analyst');
    expect(patched.membership.employeeCode).toBe(`EMP-${suffix}`);
    expect(patched.auditLogId).toBeTruthy();

    // 4. Duplicate employeeCode returns 409
    await request(app.getHttpServer())
      .patch(`/api/v1/workspace/members/${alphaSecAdminMid}`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ employeeCode: `EMP-${suffix}` })
      .expect(409);

    // 5. Primary Owner cannot lose admin role (422 PRIMARY_OWNER_PROTECTED)
    const ownerDemoteRes = await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaOwnerMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [alphaMemberRole.id] })
      .expect(422);
    expect(ownerDemoteRes.body.error.code).toBe('PRIMARY_OWNER_PROTECTED');

    // 6. Secondary admin cannot assign tenant_admin (403) and cannot assign Beta role (422)
    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaMemberMid}/roles`)
      .set('Cookie', buildCookieHeader(secJar))
      .set('X-CSRF-Token', secJar.ft360_csrf)
      .send({ roleIds: [alphaAdminRole.id] })
      .expect(403);

    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaMemberMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [betaAdminRole.id] })
      .expect(422);

    // 7. Partner cannot be assigned admin role (422)
    await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaPartnerMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [alphaAdminRole.id] })
      .expect(422);

    // 8. Valid role replacement returns non-null auditLogId
    const rolePutRes = await request(app.getHttpServer())
      .put(`/api/v1/workspace/members/${alphaMemberMid}/roles`)
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({ roleIds: [alphaMemberRole.id], reason: 'Confirm member role' })
      .expect(200);
    const rolePut = (rolePutRes.body as ApiSuccessResponse<UpdateMemberRolesResponsePayload>).data;
    expect(rolePut.assignedRoleIds).toEqual([alphaMemberRole.id]);
    expect(rolePut.auditLogId).toBeTruthy();
  });

  it('integrates Onboarding Step 4 team-invites atomically with rollback on partial failure and optimistic concurrency', async () => {
    const { jar: ownerJar } = await loginUser(alphaOwnerEmail, tenantAlpha.id);
    const ownerCookie = buildCookieHeader(ownerJar);

    // 1. Partial failure (1 valid + 1 self-invite) must roll back BOTH invite and onboarding step!
    const validFirstEmail = `4d04-partial-${suffix}@example.com`;
    await request(app.getHttpServer())
      .patch('/api/v1/workspace/onboarding/steps/team-invites')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        expectedVersion: 1,
        invitations: [
          { email: validFirstEmail, targetRoleId: alphaMemberRole.id },
          { email: alphaOwnerEmail, targetRoleId: alphaMemberRole.id },
        ],
      })
      .expect(422);

    // Verify onboarding state did NOT advance and validFirstEmail was NOT persisted
    const stateAfterFail = await request(app.getHttpServer())
      .get('/api/v1/workspace/onboarding')
      .set('Cookie', ownerCookie)
      .expect(200);
    const st = (stateAfterFail.body as ApiSuccessResponse<TenantOnboardingStatePayload>).data;
    expect(st.version).toBe(1);
    expect(st.steps.teamInvites.completed).toBe(false);

    const invListAfterFail = await request(app.getHttpServer())
      .get(`/api/v1/workspace/invitations?search=${encodeURIComponent(validFirstEmail)}`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(invListAfterFail.body.data.items).toHaveLength(0);

    // 2. Valid Step 4 submission emits invitations and advances version
    const inviteeEmail = `4d04-step4-${suffix}@example.com`;
    const okRes = await request(app.getHttpServer())
      .patch('/api/v1/workspace/onboarding/steps/team-invites')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        expectedVersion: 1,
        invitations: [
          {
            email: inviteeEmail,
            targetRoleId: alphaMemberRole.id,
            jobTitle: 'Onboarding Hire',
          },
        ],
      })
      .expect(200);
    const okData = (okRes.body as ApiSuccessResponse<TenantOnboardingStatePayload>).data;
    expect(okData.version).toBe(2);
    expect(okData.steps.teamInvites.completed).toBe(true);
    expect(okData.emittedInvitations).toHaveLength(1);
    expect(okData.emittedInvitations?.[0].invitation.invitedEmail).toBe(inviteeEmail);

    // 3. Duplicate submission with stale expectedVersion=1 returns 409 ONBOARDING_VERSION_CONFLICT
    await request(app.getHttpServer())
      .patch('/api/v1/workspace/onboarding/steps/team-invites')
      .set('Cookie', ownerCookie)
      .set('X-CSRF-Token', ownerJar.ft360_csrf)
      .send({
        expectedVersion: 1,
        invitations: [{ email: `4d04-dup-${suffix}@example.com`, targetRoleId: alphaMemberRole.id }],
      })
      .expect(409);
  });
});
