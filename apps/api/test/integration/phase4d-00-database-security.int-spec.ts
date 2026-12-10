import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { RoleEntity, TenantEntity, TenantMembershipEntity } from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RedisService } from '../../src/cache/redis.service';
import { APP_CONFIG, type AppEnvConfig } from '../../src/config/env.config';
import { DatabasePoolService } from '../../src/database/database-pool.service';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { AuthRepository } from '../../src/modules/auth/auth.repository';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';

const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d400';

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

describe('Phase 4 Stage 4D-00 — Database & Security Foundation Integration Suite (PostgreSQL 18 + Redis)', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let dbPool: DatabasePoolService;
  let redisService: RedisService;
  let txManager: TenantTransactionManager;
  let authRepo: AuthRepository;
  let sessionCache: RedisSessionCacheService;
  let passwordHashService: PasswordHashService;
  let tokenService: TokenService;
  let membershipRepo: TenantMembershipRepository;
  let rbacRepo: RbacRepository;

  const USER_PW = 'Stage4D00#Secure2026!';

  let alphaOwnerUserId: string;
  let alphaSecondAdminUserId: string;
  let alphaMemberUserId: string;
  let betaOwnerUserId: string;

  let tenantAlpha: TenantEntity;
  let tenantBeta: TenantEntity;

  let alphaOwnerMemberId: string;
  let alphaSecondAdminMemberId: string;
  let alphaMemberId: string;
  let betaOwnerMemberId: string;

  let alphaAdminRole: RoleEntity;
  let alphaMemberRole: RoleEntity;
  let betaAdminRole: RoleEntity;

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
      if (alphaKeys.length > 0) await client.del(...alphaKeys);
    }
    if (tenantBeta?.id) {
      const betaKeys = await client.keys(`t:${tenantBeta.id}:*`);
      if (betaKeys.length > 0) await client.del(...betaKeys);
    }
  }

  async function cleanStage4D00Fixtures(migratorUrl: string): Promise<void> {
    const cleanupPool = new Pool({ connectionString: migratorUrl, max: 1 });
    try {
      await cleanupPool.query(
        `DELETE FROM public.tenant_audit_logs
          WHERE tenant_id IN (SELECT id FROM public.tenants WHERE slug LIKE 'p4d00-%')`,
      );
      await cleanupPool.query(`DELETE FROM public.tenants WHERE slug LIKE 'p4d00-%'`);
      await cleanupPool.query(`DELETE FROM public.users WHERE lower(email::text) LIKE '%@phase4d00.test'`);
    } finally {
      await cleanupPool.end();
    }
  }

  async function registerAndVerifyUser(fullName: string, email: string): Promise<string> {
    const passwordHash = await passwordHashService.hashPassword(USER_PW);
    const secret = tokenService.generateOpaqueSecret();
    const user = await authRepo.registerPendingUser({
      email,
      passwordHash,
      fullName,
      phoneE164: null,
      verifyTokenHash: secret.tokenHashHex,
      verifyTtlSeconds: 900,
      requestedIp: '127.0.0.1',
    });
    await authRepo.consumeEmailVerificationToken(secret.tokenHashHex);
    return user.id;
  }

  async function provisionOrgViaRoutine(
    userId: string,
    email: string,
    slug: string,
    displayName: string,
  ): Promise<{ tenant: TenantEntity; membershipId: string; adminRole: RoleEntity; memberRole: RoleEntity }> {
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: USER_PW })
      .expect(200);
    const jar = parseSetCookies(loginRes.headers['set-cookie']);

    const regRes = await request(app.getHttpServer())
      .post('/api/v1/tenants/register')
      .set('Cookie', buildCookieHeader(jar))
      .set('X-CSRF-Token', jar.ft360_csrf)
      .send({
        displayName,
        legalName: `${displayName} LLC`,
        slug,
        organizationType: 'COMPANY',
        industry: 'SAAS_TECHNOLOGY',
        countryCode: 'US',
        defaultTimezone: 'UTC',
        defaultCurrency: 'USD',
      })
      .expect(201);

    const tenant: TenantEntity = regRes.body.data.tenant;
    const membershipId: string = regRes.body.data.membership.id;
    let adminRole!: RoleEntity;
    let memberRole!: RoleEntity;
    await txManager.withVerifiedMemberTransaction(
      { tenantId: tenant.id, actorUserId: userId, membershipId, correlationId: CORR_ID },
      async (tx) => {
        const roles = await rbacRepo.listRoles(tx, tenant.id);
        adminRole = roles.find((r) => r.slug === 'tenant_admin')!;
        memberRole = roles.find((r) => r.slug === 'member')!;
      },
    );
    return { tenant, membershipId, adminRole, memberRole };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    config = app.get<AppEnvConfig>(APP_CONFIG);
    dbPool = app.get(DatabasePoolService);
    redisService = app.get(RedisService);
    txManager = app.get(TenantTransactionManager);
    authRepo = app.get(AuthRepository);
    sessionCache = app.get(RedisSessionCacheService);
    passwordHashService = app.get(PasswordHashService);
    tokenService = app.get(TokenService);
    membershipRepo = app.get(TenantMembershipRepository);
    rbacRepo = app.get(RbacRepository);

    await cleanStage4D00Fixtures(config.database.migratorUrl);
    await cleanRedisTestKeys();

    alphaOwnerUserId = await registerAndVerifyUser('Alpha Owner', 'alpha.owner@phase4d00.test');
    alphaSecondAdminUserId = await registerAndVerifyUser('Alpha Admin2', 'alpha.admin2@phase4d00.test');
    alphaMemberUserId = await registerAndVerifyUser('Alpha Member', 'alpha.member@phase4d00.test');
    betaOwnerUserId = await registerAndVerifyUser('Beta Owner', 'beta.owner@phase4d00.test');

    const alphaProvisioned = await provisionOrgViaRoutine(
      alphaOwnerUserId,
      'alpha.owner@phase4d00.test',
      'p4d00-alpha-org',
      'P4D00 Alpha Org',
    );
    tenantAlpha = alphaProvisioned.tenant;
    alphaOwnerMemberId = alphaProvisioned.membershipId;
    alphaAdminRole = alphaProvisioned.adminRole;
    alphaMemberRole = alphaProvisioned.memberRole;

    const betaProvisioned = await provisionOrgViaRoutine(
      betaOwnerUserId,
      'beta.owner@phase4d00.test',
      'p4d00-beta-org',
      'P4D00 Beta Org',
    );
    tenantBeta = betaProvisioned.tenant;
    betaOwnerMemberId = betaProvisioned.membershipId;
    betaAdminRole = betaProvisioned.adminRole;

    // Seed second admin & ordinary member in Tenant Alpha via ft360_migrator fixture helper
    const migratorPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      const m2 = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, joined_at)
         VALUES ($1, $2, 'INTERNAL', 'ACTIVE', NOW()) RETURNING id`,
        [tenantAlpha.id, alphaSecondAdminUserId],
      );
      alphaSecondAdminMemberId = m2.rows[0].id;
      await migratorPool.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
        [tenantAlpha.id, alphaSecondAdminMemberId, alphaAdminRole.id],
      );

      const m3 = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, joined_at)
         VALUES ($1, $2, 'INTERNAL', 'ACTIVE', NOW()) RETURNING id`,
        [tenantAlpha.id, alphaMemberUserId],
      );
      alphaMemberId = m3.rows[0].id;
      await migratorPool.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
        [tenantAlpha.id, alphaMemberId, alphaMemberRole.id],
      );
    } finally {
      await migratorPool.end();
    }
  }, 90_000);

  afterAll(async () => {
    try {
      await cleanRedisTestKeys();
      await cleanStage4D00Fixtures(config.database.migratorUrl);
    } finally {
      if (app) {
        await app.close();
      }
    }
  }, 60_000);

  it('4D00-MIG & SEC-DEF: verifies Migration 0010 catalog posture, SECURITY DEFINER hardening, zero PUBLIC execute, and token_hash exclusion', async () => {
    const migRes = await dbPool.queryUnscoped<{ version: string; name: string }>(
      `SELECT version, name FROM public.schema_migrations ORDER BY version ASC`,
    );
    expect(migRes.rows.map((r) => r.version)).toEqual(
      expect.arrayContaining([
        '0001',
        '0002',
        '0003',
        '0004',
        '0005',
        '0006',
        '0007',
        '0008',
        '0009',
        '0010',
      ]),
    );

    const expectedSecurityDefinerFns = [
      'fn_actor_has_permission',
      'fn_auth_validate_session',
      'fn_invitation_accept_existing_user',
      'fn_invitation_accept_new_user',
      'fn_invitation_decline',
      'fn_invitation_list_for_authenticated_user',
      'fn_invitation_preview_by_token',
      'fn_role_is_protected_admin',
      'fn_tenant_expire_stale_invitations',
      'fn_tenant_get_workspace_member_detail',
      'fn_tenant_issue_or_resend_invitation',
      'fn_tenant_list_workspace_members',
      'fn_tenant_replace_member_roles',
      'fn_tenant_revoke_invitation',
      'fn_tenant_transition_member_status',
    ];

    const procRes = await dbPool.queryUnscoped<{
      proname: string;
      owner_name: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
    }>(
      `SELECT
         p.proname,
         pg_get_userbyid(p.proowner) AS owner_name,
         p.prosecdef,
         p.proconfig,
         has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
       FROM pg_proc p
       INNER JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname = ANY($1::text[])
       ORDER BY p.proname ASC`,
      [expectedSecurityDefinerFns],
    );

    expect(procRes.rows).toHaveLength(expectedSecurityDefinerFns.length);
    for (const fn of procRes.rows) {
      expect(fn.owner_name).toBe('ft360_migrator');
      expect(fn.prosecdef).toBe(true);
      expect(fn.public_exec).toBe(false);
      expect(fn.proconfig).toEqual(
        expect.arrayContaining([expect.stringMatching(/^search_path=pg_catalog, public/)]),
      );
    }

    // `token_hash` MUST remain unreadable by `ft360_app` and direct mutations must stay denied (42501)
    await expect(dbPool.queryUnscoped(`SELECT token_hash FROM public.tenant_invitations`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      txManager.withVerifiedMemberTransaction(
        {
          tenantId: tenantAlpha.id,
          actorUserId: alphaOwnerUserId,
          membershipId: alphaOwnerMemberId,
          correlationId: CORR_ID,
        },
        (tx) =>
          tx.query(
            `DELETE FROM public.tenant_invitations WHERE tenant_id = $1`,
            [tenantAlpha.id],
          ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Internal classification helpers MUST NOT be executable by `ft360_app`
    await expect(
      dbPool.queryUnscoped(`SELECT public.fn_role_is_protected_admin($1, $2)`, [tenantAlpha.id, alphaAdminRole.id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      dbPool.queryUnscoped(`SELECT public.fn_actor_has_permission($1, $2, 'tenant:admins:manage')`, [
        tenantAlpha.id,
        alphaOwnerUserId,
      ]),
    ).rejects.toMatchObject({ code: '42501' });

    // Security-hardened INVOKER triggers/helpers enforce fixed `search_path` and revoke PUBLIC execute
    const hardenedInvokerFns = await dbPool.queryUnscoped<{
      proname: string;
      proconfig: string[] | null;
      public_exec: boolean;
    }>(
      `SELECT p.proname, p.proconfig, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p
         INNER JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = ANY($1::text[])`,
      [[
        'fn_mask_email',
        'trigger_protect_membership_immutability',
        'trigger_protect_system_roles',
        'trigger_protect_role_permissions',
        'trigger_guard_role_assignment_escalation',
      ]],
    );
    expect(hardenedInvokerFns.rows).toHaveLength(5);
    for (const fn of hardenedInvokerFns.rows) {
      expect(fn.public_exec).toBe(false);
      expect(fn.proconfig).toEqual(
        expect.arrayContaining([expect.stringMatching(/^search_path=pg_catalog, public/)]),
      );
    }
  }, 60_000);

  it('4D00-ROLE & FK-REF: enforces system-role immutability, custom-role grant-subset escalation blocks, effective last-admin concurrency safety, and ROLE_IN_USE referential protection', async () => {
    const ownerCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaOwnerUserId,
      membershipId: alphaOwnerMemberId,
      correlationId: CORR_ID,
    };
    const memberCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaMemberUserId,
      membershipId: alphaMemberId,
      correlationId: CORR_ID,
    };

    // 1. Application users CANNOT alter system role metadata OR system role permissions (42501)
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(`UPDATE public.roles SET name = 'Hijacked Admin' WHERE id = $1`, [alphaAdminRole.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(`DELETE FROM public.roles WHERE id = $1`, [alphaAdminRole.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(`INSERT INTO public.roles (tenant_id, slug, name, is_system_role) VALUES ($1, 'fake_sys', 'Fake Sys', TRUE)`, [tenantAlpha.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(`DELETE FROM public.role_permissions WHERE tenant_id = $1 AND role_id = $2`, [
          tenantAlpha.id,
          alphaAdminRole.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const assignablePerms = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      rbacRepo.listAssignablePermissions(tx),
    );
    const permMap = new Map(assignablePerms.map((p) => [p.code, p.id]));
    expect(permMap.get('tenant:admins:manage')).toBeDefined();
    expect(permMap.get('rbac:roles:manage')).toBeDefined();

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.grantPermissionToRole(tx, {
          tenantId: tenantAlpha.id,
          roleId: alphaMemberRole.id,
          permissionId: permMap.get('tenant:admins:manage')!,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 2. Create two custom roles via Owner: `delegated_role_mgr` (NO `tenant:admins:manage`) and `custom_admin_gov` (HAS `tenant:admins:manage`)
    let delegatedRole!: RoleEntity;
    let customAdminGovRole!: RoleEntity;
    let unreferencedRole!: RoleEntity;
    let roleManagerMember!: TenantMembershipEntity;

    const roleManagerUserId = await registerAndVerifyUser('Delegated Role Mgr', 'delegated.mgr@phase4d00.test');

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      delegatedRole = await rbacRepo.createRole(tx, {
        tenantId: tenantAlpha.id,
        slug: 'delegated_role_mgr',
        name: 'Delegated Role Manager',
        isSystemRole: false,
        dataAccessScope: 'TENANT',
      });
      await rbacRepo.grantPermissionToRole(tx, {
        tenantId: tenantAlpha.id,
        roleId: delegatedRole.id,
        permissionId: permMap.get('rbac:roles:manage')!,
      });
      await rbacRepo.grantPermissionToRole(tx, {
        tenantId: tenantAlpha.id,
        roleId: delegatedRole.id,
        permissionId: permMap.get('tenant:roles:assign')!,
      });
      await rbacRepo.grantPermissionToRole(tx, {
        tenantId: tenantAlpha.id,
        roleId: delegatedRole.id,
        permissionId: permMap.get('tenant:members:read')!,
      });

      customAdminGovRole = await rbacRepo.createRole(tx, {
        tenantId: tenantAlpha.id,
        slug: 'custom_admin_gov',
        name: 'Custom Admin Governance',
        isSystemRole: false,
        dataAccessScope: 'TENANT',
      });
      await rbacRepo.grantPermissionToRole(tx, {
        tenantId: tenantAlpha.id,
        roleId: customAdminGovRole.id,
        permissionId: permMap.get('tenant:admins:manage')!,
      });

      unreferencedRole = await rbacRepo.createRole(tx, {
        tenantId: tenantAlpha.id,
        slug: 'temp_disposable',
        name: 'Disposable Role',
        isSystemRole: false,
        dataAccessScope: 'OWN',
      });

      roleManagerMember = await membershipRepo.createMembership(tx, {
        tenantId: tenantAlpha.id,
        userId: roleManagerUserId,
        membershipType: 'INTERNAL',
        status: 'ACTIVE',
      });
      await rbacRepo.assignRoleToMembership(tx, {
        tenantId: tenantAlpha.id,
        membershipId: roleManagerMember.id,
        roleId: delegatedRole.id,
        assignedByMembershipId: alphaOwnerMemberId,
      });
    });

    const delegatedCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: roleManagerUserId,
      membershipId: roleManagerMember.id,
      correlationId: CORR_ID,
    };

    // 3. Grant-subset escalation block: delegated manager CANNOT mint `tenant:admins:manage` OR `tenant:settings:manage` via direct SQL!
    await expect(
      txManager.withVerifiedMemberTransaction(delegatedCtx, (tx) =>
        rbacRepo.grantPermissionToRole(tx, {
          tenantId: tenantAlpha.id,
          roleId: unreferencedRole.id,
          permissionId: permMap.get('tenant:admins:manage')!,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(delegatedCtx, (tx) =>
        rbacRepo.grantPermissionToRole(tx, {
          tenantId: tenantAlpha.id,
          roleId: unreferencedRole.id,
          permissionId: permMap.get('tenant:settings:manage')!,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Delegated manager CANNOT assign `custom_admin_gov` or `tenant_admin` to self/member via SQL or routine
    await expect(
      txManager.withVerifiedMemberTransaction(delegatedCtx, (tx) =>
        rbacRepo.assignRoleToMembership(tx, {
          tenantId: tenantAlpha.id,
          membershipId: roleManagerMember.id,
          roleId: customAdminGovRole.id,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(delegatedCtx, (tx) =>
        rbacRepo.replaceMemberRolesViaRoutine(tx, {
          tenantId: tenantAlpha.id,
          targetMembershipId: alphaMemberId,
          roleIds: [customAdminGovRole.id],
          correlationId: CORR_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Ordinary member CANNOT assign or mutate roles
    await expect(
      txManager.withVerifiedMemberTransaction(memberCtx, (tx) =>
        rbacRepo.assignRoleToMembership(tx, {
          tenantId: tenantAlpha.id,
          membershipId: alphaMemberId,
          roleId: unreferencedRole.id,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // P1-01: `fn_tenant_replace_member_roles` / `replaceMemberRolesViaRoutine` MUST reject NULL correlationId (22023) BEFORE mutating assignments or writing audits
    const beforeMemberRoleRows = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ role_id: string }>(
        `SELECT role_id FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 ORDER BY role_id`,
        [tenantAlpha.id, alphaMemberId],
      ),
    );
    const beforeRoleAuditCnt = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_MEMBER_ROLES_UPDATED'`,
        [tenantAlpha.id],
      ),
    );
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.replaceMemberRolesViaRoutine(tx, {
          tenantId: tenantAlpha.id,
          targetMembershipId: alphaMemberId,
          roleIds: [delegatedRole.id],
          reason: 'NULL correlationId rejection test',
          correlationId: null as unknown as string,
        }),
      ),
    ).rejects.toMatchObject({
      code: '22023',
      message: expect.stringContaining('VALIDATION_ERROR: correlation_id is required'),
    });

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const afterNullRoleRows = await tx.query<{ role_id: string }>(
        `SELECT role_id FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 ORDER BY role_id`,
        [tenantAlpha.id, alphaMemberId],
      );
      expect(afterNullRoleRows.rows).toEqual(beforeMemberRoleRows.rows);
      const afterNullAuditCnt = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_MEMBER_ROLES_UPDATED'`,
        [tenantAlpha.id],
      );
      expect(afterNullAuditCnt.rows[0].cnt).toBe(beforeRoleAuditCnt.rows[0].cnt);

      // Positive verification: successful role replacement writes audit row and returns non-null auditLogId
      const swapRes = await rbacRepo.replaceMemberRolesViaRoutine(tx, {
        tenantId: tenantAlpha.id,
        targetMembershipId: alphaMemberId,
        roleIds: [unreferencedRole.id],
        reason: 'Stage 4D-00 verified role replacement',
        correlationId: CORR_ID,
      });
      expect(swapRes.assignedRoleIds).toEqual([unreferencedRole.id]);
      expect(swapRes.auditLogId).toMatch(/^[0-9a-f-]{36}$/i);
      const auditMatch = await tx.query<{ event_type: string; correlation_id: string }>(
        `SELECT event_type, correlation_id FROM public.tenant_audit_logs WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, swapRes.auditLogId],
      );
      expect(auditMatch.rows[0]).toEqual({
        event_type: 'TENANT_MEMBER_ROLES_UPDATED',
        correlation_id: CORR_ID,
      });

      const restoreRes = await rbacRepo.replaceMemberRolesViaRoutine(tx, {
        tenantId: tenantAlpha.id,
        targetMembershipId: alphaMemberId,
        roleIds: beforeMemberRoleRows.rows.map((r) => r.role_id),
        reason: 'Restore original member role',
        correlationId: CORR_ID,
      });
      expect(restoreRes.auditLogId).toMatch(/^[0-9a-f-]{36}$/i);
    });

    // Atomic audit-failure rollback check for `fn_tenant_replace_member_roles`
    const roleAuditFailCorrId = '99999999-9999-4999-8999-999999999999';
    const roleFailPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await roleFailPool.query(`
        CREATE OR REPLACE FUNCTION public.test_fail_audit_insert_4d00() RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'SIMULATED_AUDIT_FAILURE_4D00' USING ERRCODE = '40001';
        END;
        $$;
        DROP TRIGGER IF EXISTS trg_test_fail_audit_insert_4d00 ON public.tenant_audit_logs;
        CREATE TRIGGER trg_test_fail_audit_insert_4d00
          BEFORE INSERT ON public.tenant_audit_logs
          FOR EACH ROW
          WHEN (NEW.correlation_id = '${roleAuditFailCorrId}'::uuid)
          EXECUTE FUNCTION public.test_fail_audit_insert_4d00();
      `);
      await expect(
        txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
          rbacRepo.replaceMemberRolesViaRoutine(tx, {
            tenantId: tenantAlpha.id,
            targetMembershipId: alphaMemberId,
            roleIds: [unreferencedRole.id],
            reason: 'Simulated audit insert failure rollback',
            correlationId: roleAuditFailCorrId,
          }),
        ),
      ).rejects.toMatchObject({ code: '40001' });

      await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
        const rolledBackRoles = await tx.query<{ role_id: string }>(
          `SELECT role_id FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 ORDER BY role_id`,
          [tenantAlpha.id, alphaMemberId],
        );
        expect(rolledBackRoles.rows).toEqual(beforeMemberRoleRows.rows);
      });
    } finally {
      await roleFailPool.query(`
        DROP TRIGGER IF EXISTS trg_test_fail_audit_insert_4d00 ON public.tenant_audit_logs;
        DROP FUNCTION IF EXISTS public.test_fail_audit_insert_4d00();
      `);
      await roleFailPool.end();
    }

    // 4. External (`PARTNER`) membership CANNOT receive custom role holding `tenant:admins:manage`
    const partnerUserId = await registerAndVerifyUser('Partner User', 'partner.user@phase4d00.test');
    let partnerMember!: TenantMembershipEntity;
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      partnerMember = await membershipRepo.createMembership(tx, {
        tenantId: tenantAlpha.id,
        userId: partnerUserId,
        membershipType: 'PARTNER',
        status: 'ACTIVE',
      });
    });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.assignRoleToMembership(tx, {
          tenantId: tenantAlpha.id,
          membershipId: partnerMember.id,
          roleId: customAdminGovRole.id,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Reverse path: granting `tenant:admins:manage` onto a custom role ALREADY assigned to `PARTNER` fails (42501)!
    await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      rbacRepo.assignRoleToMembership(tx, {
        tenantId: tenantAlpha.id,
        membershipId: partnerMember.id,
        roleId: unreferencedRole.id,
      }),
    );
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.grantPermissionToRole(tx, {
          tenantId: tenantAlpha.id,
          roleId: unreferencedRole.id,
          permissionId: permMap.get('tenant:admins:manage')!,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 5. Role Referential Integrity (`ROLE_IN_USE`): deleting a role in use FAILS (23503), leaving assignments intact
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.deleteRole(tx, tenantAlpha.id, unreferencedRole.id),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // Verify assignment survived cleanly; remove assignment and confirm role deletes cleanly when unused!
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const usage = await rbacRepo.getRoleUsageCounts(tx, tenantAlpha.id, unreferencedRole.id);
      expect(usage.assignmentCount).toBe(1);
      await tx.query(
        `DELETE FROM public.user_role_assignments WHERE tenant_id = $1 AND role_id = $2`,
        [tenantAlpha.id, unreferencedRole.id],
      );
      await expect(rbacRepo.deleteRole(tx, tenantAlpha.id, unreferencedRole.id)).resolves.toBe(true);
    });

    // 6. Concurrent Last Effective Admin Protection covering custom `tenant:admins:manage` roles!
    // Create an isolated Org Gamma where Admins hold custom `custom_gamma_gov` (NOT `tenant_admin` slug!) and race removal.
    const gammaUserA = await registerAndVerifyUser('Gamma A', 'gamma.a@phase4d00.test');
    const gammaUserB = await registerAndVerifyUser('Gamma B', 'gamma.b@phase4d00.test');
    const gammaOrg = await provisionOrgViaRoutine(
      gammaUserA,
      'gamma.a@phase4d00.test',
      'p4d00-gamma-custom-gov',
      'Gamma Custom Gov Org',
    );
    const gammaGovPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    let gammaCustomGovRoleId!: string;
    let gammaMemberBId!: string;
    try {
      const govR = await gammaGovPool.query<{ id: string }>(
        `INSERT INTO public.roles (tenant_id, slug, name, is_system_role, data_access_scope)
         VALUES ($1, 'gamma_gov', 'Gamma Governance', FALSE, 'TENANT') RETURNING id`,
        [gammaOrg.tenant.id],
      );
      gammaCustomGovRoleId = govR.rows[0].id;
      await gammaGovPool.query(
        `INSERT INTO public.role_permissions (tenant_id, role_id, permission_id) VALUES ($1, $2, $3)`,
        [gammaOrg.tenant.id, gammaCustomGovRoleId, permMap.get('tenant:admins:manage')!],
      );
      const gmB = await gammaGovPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, membership_type, status, joined_at)
         VALUES ($1, $2, 'INTERNAL', 'ACTIVE', NOW()) RETURNING id`,
        [gammaOrg.tenant.id, gammaUserB],
      );
      gammaMemberBId = gmB.rows[0].id;
      await gammaGovPool.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
        [gammaOrg.tenant.id, gammaMemberBId, gammaCustomGovRoleId],
      );
      // Swap Gamma A off `tenant_admin` onto `gamma_gov` too so ONLY custom role `gamma_gov` carries admin power!
      await gammaGovPool.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
        [gammaOrg.tenant.id, gammaOrg.membershipId, gammaCustomGovRoleId],
      );
      await gammaGovPool.query(
        `DELETE FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 AND role_id = $3`,
        [gammaOrg.tenant.id, gammaOrg.membershipId, gammaOrg.adminRole.id],
      );

      // Simultaneous removal of the two custom-admin assignments serializes cleanly: 1 succeeds, 1 aborts (42501)!
      const p1 = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
      const p2 = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
      try {
        const race = await Promise.allSettled([
          p1.query(
            `DELETE FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 AND role_id = $3`,
            [gammaOrg.tenant.id, gammaOrg.membershipId, gammaCustomGovRoleId],
          ),
          p2.query(
            `DELETE FROM public.user_role_assignments WHERE tenant_id = $1 AND membership_id = $2 AND role_id = $3`,
            [gammaOrg.tenant.id, gammaMemberBId, gammaCustomGovRoleId],
          ),
        ]);
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
      } finally {
        await p1.end();
        await p2.end();
      }
    } finally {
      await gammaGovPool.end();
    }
  }, 60_000);

  it('4D00-INV-LIFE: enforces full invitation lifecycle (issue, resend, revoke, preview, accept-existing, accept-new + races, decline, ROLE_IN_USE, audit & zero raw token storage)', async () => {
    const ownerCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaOwnerUserId,
      membershipId: alphaOwnerMemberId,
      correlationId: CORR_ID,
    };

    // Create a custom role in Alpha to also verify ROLE_IN_USE against invitations
    let inviteRole!: RoleEntity;
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      inviteRole = await rbacRepo.createRole(tx, {
        tenantId: tenantAlpha.id,
        slug: 'invite_target_rep',
        name: 'Sales Representative',
        isSystemRole: false,
        dataAccessScope: 'TEAM',
      });
    });

    const existingInviteeEmail = 'existing.invitee@phase4d00.test';
    const existingInviteeId = await registerAndVerifyUser('Existing Invitee', existingInviteeEmail);

    const newInviteeEmail = 'new.invitee@phase4d00.test';
    const declineInviteeEmail = 'decline.invitee@phase4d00.test';
    const declineInviteeId = await registerAndVerifyUser('Decline Invitee', declineInviteeEmail);

    const tok1 = tokenService.generateOpaqueSecret();
    const tok1Resent = tokenService.generateOpaqueSecret();
    const tokNew = tokenService.generateOpaqueSecret();
    const tokDecline = tokenService.generateOpaqueSecret();
    const tokRevoke = tokenService.generateOpaqueSecret();

    // 1. Issue invitations + verify unauthorized member & self-invite & external admin invite fail
    await expect(
      txManager.withVerifiedMemberTransaction(
        {
          tenantId: tenantAlpha.id,
          actorUserId: alphaMemberUserId,
          membershipId: alphaMemberId,
          correlationId: CORR_ID,
        },
        (tx) =>
          tx.query(
            `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'Rep', $4::char(64), NULL, 60, $5)`,
            [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tok1.tokenHashHex, CORR_ID],
          ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, 'alpha.owner@phase4d00.test'::citext, 'INTERNAL', $2, 'Owner', $3::char(64), NULL, 60, $4)`,
          [tenantAlpha.id, alphaMemberRole.id, tok1.tokenHashHex, CORR_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, 'ext.admin@phase4d00.test'::citext, 'PARTNER', $2, 'Partner', $3::char(64), NULL, 60, $4)`,
          [tenantAlpha.id, alphaAdminRole.id, tok1.tokenHashHex, CORR_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    let invExistingId!: string;
    let existingInviteeMemberId!: string;
    let invDeclineId!: string;
    let invRevokeId!: string;

    // P1-01: Issue invitation with NULL correlationId MUST reject (22023) before creating invitation or audit row
    const beforeIssueAuditCnt = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_CREATED'`,
        [tenantAlpha.id],
      ),
    );
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, 'null.corr.issue@phase4d00.test'::citext, 'INTERNAL', $2, 'Analyst', $3::char(64), NULL, 60, NULL)`,
          [tenantAlpha.id, inviteRole.id, tokenService.generateOpaqueSecret().tokenHashHex],
        ),
      ),
    ).rejects.toMatchObject({
      code: '22023',
      message: expect.stringContaining('VALIDATION_ERROR: correlation_id is required'),
    });
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const ghostInv = await tx.query(
        `SELECT id FROM public.tenant_invitations WHERE tenant_id = $1 AND invited_email = 'null.corr.issue@phase4d00.test'::citext`,
        [tenantAlpha.id],
      );
      expect(ghostInv.rows).toHaveLength(0);
      const afterNullIssueAuditCnt = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_CREATED'`,
        [tenantAlpha.id],
      );
      expect(afterNullIssueAuditCnt.rows[0].cnt).toBe(beforeIssueAuditCnt.rows[0].cnt);

      const r1 = await tx.query<{ invitation_id: string; status: string; audit_log_id: string }>(
        `SELECT invitation_id, status, audit_log_id FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'AE', $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tok1.tokenHashHex, CORR_ID],
      );
      invExistingId = r1.rows[0].invitation_id;
      expect(r1.rows[0].status).toBe('PENDING');
      expect(r1.rows[0].audit_log_id).toMatch(/^[0-9a-f-]{36}$/i);
      const createdAudit = await tx.query<{ event_type: string; correlation_id: string }>(
        `SELECT event_type, correlation_id FROM public.tenant_audit_logs WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, r1.rows[0].audit_log_id],
      );
      expect(createdAudit.rows[0]).toEqual({
        event_type: 'TENANT_INVITATION_CREATED',
        correlation_id: CORR_ID,
      });
    });

    // Duplicate PENDING blocked (23505) in isolated transaction
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'AE', $4::char(64), NULL, 60, $5)`,
          [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tokenService.generateOpaqueSecret().tokenHashHex, CORR_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // Resend inside cooldown fails -> cooldown=0 succeeds, rotates token hash & increments resend_count!
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'AE', $4::char(64), $5, 60, $6)`,
          [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tok1Resent.tokenHashHex, invExistingId, CORR_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    // P1-01: Resend invitation with NULL correlationId MUST reject (22023) before altering resend_count/timestamps or writing audits
    const invBeforeResend = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ status: string; resend_count: number; last_sent_at: Date; expires_at: Date }>(
        `SELECT status, resend_count, last_sent_at, expires_at FROM public.tenant_invitations WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, invExistingId],
      ),
    );
    const beforeResendAuditCnt = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_RESENT'`,
        [tenantAlpha.id],
      ),
    );
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'AE', $4::char(64), $5, 0, NULL)`,
          [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tok1Resent.tokenHashHex, invExistingId],
        ),
      ),
    ).rejects.toMatchObject({
      code: '22023',
      message: expect.stringContaining('VALIDATION_ERROR: correlation_id is required'),
    });

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const invAfterNullResend = await tx.query<{ status: string; resend_count: number; last_sent_at: Date; expires_at: Date }>(
        `SELECT status, resend_count, last_sent_at, expires_at FROM public.tenant_invitations WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, invExistingId],
      );
      expect(invAfterNullResend.rows[0]).toEqual(invBeforeResend.rows[0]);
      const afterNullResendAuditCnt = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_RESENT'`,
        [tenantAlpha.id],
      );
      expect(afterNullResendAuditCnt.rows[0].cnt).toBe(beforeResendAuditCnt.rows[0].cnt);

      const rResend = await tx.query<{ resend_count: number; audit_log_id: string }>(
        `SELECT resend_count, audit_log_id FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'AE', $4::char(64), $5, 0, $6)`,
        [tenantAlpha.id, existingInviteeEmail, inviteRole.id, tok1Resent.tokenHashHex, invExistingId, CORR_ID],
      );
      expect(rResend.rows[0].resend_count).toBe(1);
      expect(rResend.rows[0].audit_log_id).toMatch(/^[0-9a-f-]{36}$/i);
      const resendAudit = await tx.query<{ event_type: string; correlation_id: string }>(
        `SELECT event_type, correlation_id FROM public.tenant_audit_logs WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, rResend.rows[0].audit_log_id],
      );
      expect(resendAudit.rows[0]).toEqual({
        event_type: 'TENANT_INVITATION_RESENT',
        correlation_id: CORR_ID,
      });

      await tx.query(
        `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, 'SDR', $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, newInviteeEmail, alphaMemberRole.id, tokNew.tokenHashHex, CORR_ID],
      );

      const rDec = await tx.query<{ invitation_id: string }>(
        `SELECT invitation_id FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'CLIENT_PORTAL', $3, NULL, $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, declineInviteeEmail, alphaMemberRole.id, tokDecline.tokenHashHex, CORR_ID],
      );
      invDeclineId = rDec.rows[0].invitation_id;

      const rRev = await tx.query<{ invitation_id: string }>(
        `SELECT invitation_id FROM public.fn_tenant_issue_or_resend_invitation($1, 'revoked.target@phase4d00.test'::citext, 'INTERNAL', $2, NULL, $3::char(64), NULL, 60, $4)`,
        [tenantAlpha.id, alphaMemberRole.id, tokRevoke.tokenHashHex, CORR_ID],
      );
      invRevokeId = rRev.rows[0].invitation_id;
    });

    // Deleting `inviteRole` referenced by PENDING invitation fails with 23503 ROLE_IN_USE
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        rbacRepo.deleteRole(tx, tenantAlpha.id, inviteRole.id),
      ),
    ).rejects.toMatchObject({
      code: '23503',
    });

    // 2. Preview: stale old token hash rejected; rotated hash returns masked email & existingAccountDetected
    await expect(
      dbPool.queryUnscoped(`SELECT * FROM public.fn_invitation_preview_by_token($1::char(64))`, [tok1.tokenHashHex]),
    ).rejects.toMatchObject({ code: '22023' });

    const previewRes = await dbPool.queryUnscoped<{
      valid: boolean;
      invited_email_masked: string;
      existing_account_detected: boolean;
      role_name: string;
    }>(`SELECT * FROM public.fn_invitation_preview_by_token($1::char(64))`, [tok1Resent.tokenHashHex]);
    expect(previewRes.rows[0]).toMatchObject({
      valid: true,
      invited_email_masked: 'e***@phase4d00.test',
      existing_account_detected: true,
      role_name: 'Sales Representative',
    });

    // Wrong user mailbox CANNOT accept or decline and leaves invitation unburned!
    const wrongLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'alpha.member@phase4d00.test', password: USER_PW })
      .expect(200);
    await expect(
      txManager.withAuthenticatedUserTransaction(alphaMemberUserId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`, [
          tok1Resent.tokenHashHex,
          wrongLogin.body.data.sessionId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      txManager.withAuthenticatedUserTransaction(alphaMemberUserId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_decline($1::char(64), 'Not mine', $2)`, [
          tokDecline.tokenHashHex,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 3. Verified matching existing user lists inbox, accepts, binds session, writes USER_ONBOARDING dual audit, blocks replay!
    const existLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: existingInviteeEmail, password: USER_PW })
      .expect(200);
    const existSessionId: string = existLogin.body.data.sessionId;

    await txManager.withAuthenticatedUserTransaction(existingInviteeId, async (tx) => {
      const inbox = await tx.query<{ invitation_id: string }>(
        `SELECT invitation_id FROM public.fn_invitation_list_for_authenticated_user()`,
      );
      expect(inbox.rows.map((r) => r.invitation_id)).toContain(invExistingId);

      const accepted = await tx.query<{ tenant_id: string; target_role_id: string; membership_id: string }>(
        `SELECT tenant_id, target_role_id, membership_id
           FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`,
        [tok1Resent.tokenHashHex, existSessionId, CORR_ID],
      );
      expect(accepted.rows[0].tenant_id).toBe(tenantAlpha.id);
      expect(accepted.rows[0].target_role_id).toBe(inviteRole.id);
      existingInviteeMemberId = accepted.rows[0].membership_id;
    });

    // Replay of accepted token rejected
    await expect(
      txManager.withAuthenticatedUserTransaction(existingInviteeId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`, [
          tok1Resent.tokenHashHex,
          existSessionId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    // 4. Verified matching user declines invitation (`DECLINED`), blocks subsequent accept or revoke!
    await txManager.withAuthenticatedUserTransaction(declineInviteeId, async (tx) => {
      const dec = await tx.query<{ invitation_id: string; status: string }>(
        `SELECT invitation_id, status FROM public.fn_invitation_decline($1::char(64), 'Wrong workspace', $2)`,
        [tokDecline.tokenHashHex, CORR_ID],
      );
      expect(dec.rows[0]).toEqual({ invitation_id: invDeclineId, status: 'DECLINED' });
    });

    const declineLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: declineInviteeEmail, password: USER_PW })
      .expect(200);
    await expect(
      txManager.withAuthenticatedUserTransaction(declineInviteeId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`, [
          tokDecline.tokenHashHex,
          declineLogin.body.data.sessionId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    // 5. Revoke invitation: reject NULL correlationId pre-mutation (22023), then revoke with audit & non-null audit_log_id
    const beforeRevokeAuditCnt = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_REVOKED'`,
        [tenantAlpha.id],
      ),
    );
    await expect(
      txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
        tx.query(`SELECT * FROM public.fn_tenant_revoke_invitation($1, $2, 'Missing corr', NULL)`, [
          tenantAlpha.id,
          invRevokeId,
        ]),
      ),
    ).rejects.toMatchObject({
      code: '22023',
      message: expect.stringContaining('VALIDATION_ERROR: correlation_id is required'),
    });

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const stillPending = await tx.query<{ status: string; revoked_at: Date | null }>(
        `SELECT status, revoked_at FROM public.tenant_invitations WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, invRevokeId],
      );
      expect(stillPending.rows[0]).toEqual({ status: 'PENDING', revoked_at: null });
      const afterNullRevokeAuditCnt = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.tenant_audit_logs WHERE tenant_id = $1 AND event_type = 'TENANT_INVITATION_REVOKED'`,
        [tenantAlpha.id],
      );
      expect(afterNullRevokeAuditCnt.rows[0].cnt).toBe(beforeRevokeAuditCnt.rows[0].cnt);

      const rev = await tx.query<{ invitation_id: string; status: string; audit_log_id: string }>(
        `SELECT invitation_id, status, audit_log_id FROM public.fn_tenant_revoke_invitation($1, $2, 'No longer needed', $3)`,
        [tenantAlpha.id, invRevokeId, CORR_ID],
      );
      expect(rev.rows[0].invitation_id).toBe(invRevokeId);
      expect(rev.rows[0].status).toBe('REVOKED');
      expect(rev.rows[0].audit_log_id).toMatch(/^[0-9a-f-]{36}$/i);
      const revAudit = await tx.query<{ event_type: string; correlation_id: string }>(
        `SELECT event_type, correlation_id FROM public.tenant_audit_logs WHERE tenant_id = $1 AND id = $2`,
        [tenantAlpha.id, rev.rows[0].audit_log_id],
      );
      expect(revAudit.rows[0]).toEqual({
        event_type: 'TENANT_INVITATION_REVOKED',
        correlation_id: CORR_ID,
      });
    });
    await expect(
      dbPool.queryUnscoped(`SELECT * FROM public.fn_invitation_preview_by_token($1::char(64))`, [tokRevoke.tokenHashHex]),
    ).rejects.toMatchObject({ code: '22023' });

    // 6. Concurrent accept-new-user race + duplicate global email preservation
    const pwHash = await passwordHashService.hashPassword(USER_PW);
    const acceptRace = await Promise.allSettled([
      dbPool.queryUnscoped(
        `SELECT * FROM public.fn_invitation_accept_new_user($1::char(64), $2, 'New Invitee A', NULL, $3::char(64), $4::char(64), 3600, 86400, $5)`,
        [
          tokNew.tokenHashHex,
          pwHash,
          tokenService.generateOpaqueSecret().tokenHashHex,
          tokenService.generateOpaqueSecret().tokenHashHex,
          CORR_ID,
        ],
      ),
      dbPool.queryUnscoped(
        `SELECT * FROM public.fn_invitation_accept_new_user($1::char(64), $2, 'New Invitee B', NULL, $3::char(64), $4::char(64), 3600, 86400, $5)`,
        [
          tokNew.tokenHashHex,
          pwHash,
          tokenService.generateOpaqueSecret().tokenHashHex,
          tokenService.generateOpaqueSecret().tokenHashHex,
          CORR_ID,
        ],
      ),
    ]);
    expect(acceptRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(acceptRace.filter((r) => r.status === 'rejected')).toHaveLength(1);

    // Pre-registered user (`race.existing@phase4d00.test`) via `/auth/register` keeps PENDING invite unburned if `accept_new_user` runs!
    const preRegEmail = 'race.existing@phase4d00.test';
    await registerAndVerifyUser('Pre Reg', preRegEmail);
    const tokRacePre = tokenService.generateOpaqueSecret();
    await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query(
        `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, NULL, $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, preRegEmail, alphaMemberRole.id, tokRacePre.tokenHashHex, CORR_ID],
      ),
    );
    await expect(
      dbPool.queryUnscoped(
        `SELECT * FROM public.fn_invitation_accept_new_user($1::char(64), $2, 'Dup Try', NULL, NULL, NULL, NULL, NULL, $3)`,
        [tokRacePre.tokenHashHex, pwHash, CORR_ID],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    // Invite MUST still preview cleanly as PENDING (unburned)!
    const stillPending = await dbPool.queryUnscoped<{ valid: boolean }>(
      `SELECT valid FROM public.fn_invitation_preview_by_token($1::char(64))`,
      [tokRacePre.tokenHashHex],
    );
    expect(stillPending.rows[0].valid).toBe(true);

    // 7. Expired invitation rejection (preview, accept_existing, accept_new, decline) + sweeper
    const expiredTargetEmail = 'expired.target@phase4d00.test';
    const expiredUserId = await registerAndVerifyUser('Expired Target', expiredTargetEmail);
    const expiredTok = tokenService.generateOpaqueSecret();
    let invExpiredId!: string;
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const rExp = await tx.query<{ invitation_id: string }>(
        `SELECT invitation_id FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, NULL, $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, expiredTargetEmail, alphaMemberRole.id, expiredTok.tokenHashHex, CORR_ID],
      );
      invExpiredId = rExp.rows[0].invitation_id;
    });
    const expMigrator = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await expMigrator.query(
        `UPDATE public.tenant_invitations
            SET created_at = NOW() - INTERVAL '2 days',
                last_sent_at = NOW() - INTERVAL '2 days',
                expires_at = NOW() - INTERVAL '5 minutes'
          WHERE id = $1`,
        [invExpiredId],
      );
    } finally {
      await expMigrator.end();
    }

    const expLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: expiredTargetEmail, password: USER_PW })
      .expect(200);
    await expect(
      dbPool.queryUnscoped(`SELECT * FROM public.fn_invitation_preview_by_token($1::char(64))`, [expiredTok.tokenHashHex]),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      txManager.withAuthenticatedUserTransaction(expiredUserId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`, [
          expiredTok.tokenHashHex,
          expLogin.body.data.sessionId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      dbPool.queryUnscoped(
        `SELECT * FROM public.fn_invitation_accept_new_user($1::char(64), $2, 'Late User', NULL, NULL, NULL, NULL, NULL, $3)`,
        [expiredTok.tokenHashHex, pwHash, CORR_ID],
      ),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      txManager.withAuthenticatedUserTransaction(expiredUserId, (tx) =>
        tx.query(`SELECT * FROM public.fn_invitation_decline($1::char(64), 'Too late', $2)`, [
          expiredTok.tokenHashHex,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '22023' });

    // Unscoped `ft360_app` global sweep blocked (42501); tenant-scoped admin sweep marks overdue row EXPIRED cleanly!
    await expect(
      dbPool.queryUnscoped(`SELECT public.fn_tenant_expire_stale_invitations(NULL, 10)`),
    ).rejects.toMatchObject({ code: '42501' });
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const swept = await tx.query<{ cnt: number }>(
        `SELECT public.fn_tenant_expire_stale_invitations($1, 10) AS cnt`,
        [tenantAlpha.id],
      );
      expect(swept.rows[0].cnt).toBeGreaterThanOrEqual(1);
    });

    // 8. Unauthorized revoke & cross-tenant RLS/SECURITY DEFINER invitation abuse rejected (42501 / 0 rows)
    const betaCtx = {
      tenantId: tenantBeta.id,
      actorUserId: betaOwnerUserId,
      membershipId: betaOwnerMemberId,
      correlationId: CORR_ID,
    };
    const alphaOrdinaryCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaMemberUserId,
      membershipId: alphaMemberId,
      correlationId: CORR_ID,
    };
    await expect(
      txManager.withVerifiedMemberTransaction(alphaOrdinaryCtx, (tx) =>
        tx.query(`SELECT * FROM public.fn_tenant_revoke_invitation($1, $2, 'Unauthorized', $3)`, [
          tenantAlpha.id,
          invExistingId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await txManager.withVerifiedMemberTransaction(betaCtx, async (tx) => {
      const crossRows = await tx.query(`SELECT id FROM public.tenant_invitations WHERE tenant_id = $1`, [tenantAlpha.id]);
      expect(crossRows.rows).toHaveLength(0);
    });
    await expect(
      txManager.withVerifiedMemberTransaction(betaCtx, (tx) =>
        tx.query(
          `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, 'cross.probe@phase4d00.test'::citext, 'INTERNAL', $2, NULL, $3::char(64), NULL, 60, $4)`,
          [tenantAlpha.id, alphaMemberRole.id, tokenService.generateOpaqueSecret().tokenHashHex, CORR_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      txManager.withVerifiedMemberTransaction(betaCtx, (tx) =>
        tx.query(`SELECT * FROM public.fn_tenant_revoke_invitation($1, $2, 'Cross probe', $3)`, [
          tenantAlpha.id,
          invExistingId,
          CORR_ID,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 9. Re-inviting a REVOKED prior admin as PARTNER clears old admin role (zero privilege resurrection)
    const reInviteTok = tokenService.generateOpaqueSecret();
    await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      membershipRepo.transitionMemberStatus(tx, {
        tenantId: tenantAlpha.id,
        targetMembershipId: existingInviteeMemberId,
        action: 'REVOKE',
        reason: 'Offboarding before external contractor re-hire',
        correlationId: CORR_ID,
      }),
    );
    await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query(
        `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'PARTNER', $3, 'External', $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, existingInviteeEmail, alphaMemberRole.id, reInviteTok.tokenHashHex, CORR_ID],
      ),
    );
    await txManager.withAuthenticatedUserTransaction(existingInviteeId, async (tx) => {
      const reAcc = await tx.query<{ target_role_id: string; membership_type: string }>(
        `SELECT target_role_id, membership_type FROM public.fn_invitation_accept_existing_user($1::char(64), $2, $3)`,
        [reInviteTok.tokenHashHex, existSessionId, CORR_ID],
      );
      expect(reAcc.rows[0]).toEqual({ target_role_id: alphaMemberRole.id, membership_type: 'PARTNER' });
    });
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const detailAfterRehire = await membershipRepo.getWorkspaceMemberDetail(tx, tenantAlpha.id, existingInviteeMemberId);
      expect(detailAfterRehire?.roles.map((r) => r.id)).toEqual([alphaMemberRole.id]);
    });

    // 10. Verify audit trail recorded every event cleanly without exposing raw tokens
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const audits = await tx.query<{ event_type: string; actor_plane: string; metadata: Record<string, unknown> }>(
        `SELECT event_type, actor_plane, metadata
           FROM public.tenant_audit_logs
          WHERE tenant_id = $1 AND resource_type = 'INVITATION'`,
        [tenantAlpha.id],
      );
      const types = audits.rows.map((a) => a.event_type);
      expect(types).toEqual(
        expect.arrayContaining([
          'TENANT_INVITATION_CREATED',
          'TENANT_INVITATION_RESENT',
          'TENANT_INVITATION_ACCEPTED',
          'TENANT_INVITATION_DECLINED',
          'TENANT_INVITATION_REVOKED',
        ]),
      );
      for (const row of audits.rows) {
        const serialized = JSON.stringify(row.metadata);
        expect(serialized).not.toContain(tok1.rawToken);
        expect(serialized).not.toContain(tok1Resent.rawToken);
        expect(serialized).not.toContain(tokNew.rawToken);
      }
    });

    // 11. Atomic revert verification when audit insertion fails on invitation issue & revoke
    const invAuditFailCorrId = '99999999-9999-4999-8999-999999999999';
    const revertTargetEmail = 'revert.target@phase4d00.test';
    const revertNewEmail = 'revert.new@phase4d00.test';
    let rollbackTargetInvId!: string;
    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const seed = await tx.query<{ invitation_id: string }>(
        `SELECT invitation_id FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, NULL, $4::char(64), NULL, 60, $5)`,
        [tenantAlpha.id, revertTargetEmail, alphaMemberRole.id, tokenService.generateOpaqueSecret().tokenHashHex, CORR_ID],
      );
      rollbackTargetInvId = seed.rows[0].invitation_id;
    });

    const invFailPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await invFailPool.query(`
        CREATE OR REPLACE FUNCTION public.test_fail_inv_audit_4d00() RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'SIMULATED_INV_AUDIT_FAILURE_4D00' USING ERRCODE = '40001';
        END;
        $$;
        DROP TRIGGER IF EXISTS trg_test_fail_inv_audit_4d00 ON public.tenant_audit_logs;
        CREATE TRIGGER trg_test_fail_inv_audit_4d00
          BEFORE INSERT ON public.tenant_audit_logs
          FOR EACH ROW
          WHEN (NEW.correlation_id = '${invAuditFailCorrId}'::uuid)
          EXECUTE FUNCTION public.test_fail_inv_audit_4d00();
      `);

      await expect(
        txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
          tx.query(
            `SELECT * FROM public.fn_tenant_issue_or_resend_invitation($1, $2::citext, 'INTERNAL', $3, NULL, $4::char(64), NULL, 60, $5)`,
            [tenantAlpha.id, revertNewEmail, alphaMemberRole.id, tokenService.generateOpaqueSecret().tokenHashHex, invAuditFailCorrId],
          ),
        ),
      ).rejects.toMatchObject({ code: '40001' });

      await expect(
        txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
          tx.query(`SELECT * FROM public.fn_tenant_revoke_invitation($1, $2, $3, $4)`, [
            tenantAlpha.id,
            rollbackTargetInvId,
            'Audit failure atomic revert',
            invAuditFailCorrId,
          ]),
        ),
      ).rejects.toMatchObject({ code: '40001' });

      await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
        const uncreated = await tx.query(
          `SELECT id FROM public.tenant_invitations WHERE tenant_id = $1 AND invited_email = $2::citext`,
          [tenantAlpha.id, revertNewEmail],
        );
        expect(uncreated.rows).toHaveLength(0);
        const stillPendingTarget = await tx.query<{ status: string; revoked_at: Date | null }>(
          `SELECT status, revoked_at FROM public.tenant_invitations WHERE tenant_id = $1 AND id = $2`,
          [tenantAlpha.id, rollbackTargetInvId],
        );
        expect(stillPendingTarget.rows[0]).toEqual({ status: 'PENDING', revoked_at: null });
      });
    } finally {
      await invFailPool.query(`
        DROP TRIGGER IF EXISTS trg_test_fail_inv_audit_4d00 ON public.tenant_audit_logs;
        DROP FUNCTION IF EXISTS public.test_fail_inv_audit_4d00();
      `);
      await invFailPool.end();
    }
  }, 60_000);

  it('4D00-DIR & 4D00-SESS: enforces member directory privacy (D4), multi-tenant session isolation on member suspend/revoke, and Layer 2 PG tenant status check', async () => {
    const ownerCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaOwnerUserId,
      membershipId: alphaOwnerMemberId,
      correlationId: CORR_ID,
    };
    const memberCtx = {
      tenantId: tenantAlpha.id,
      actorUserId: alphaMemberUserId,
      membershipId: alphaMemberId,
      correlationId: CORR_ID,
    };

    // 1. Directory default (`allow_member_directory_view = FALSE`): ordinary member blocked (42501), manager allowed!
    await expect(
      txManager.withVerifiedMemberTransaction(memberCtx, (tx) =>
        membershipRepo.listWorkspaceMembers(tx, { tenantId: tenantAlpha.id }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      const mgrList = await membershipRepo.listWorkspaceMembers(tx, {
        tenantId: tenantAlpha.id,
        limit: 50,
      });
      expect(mgrList.length).toBeGreaterThanOrEqual(3);
      const detail = await membershipRepo.getWorkspaceMemberDetail(tx, tenantAlpha.id, alphaMemberId);
      expect(detail?.effectivePermissions).toContain('tenant:organization:read');
    });

    // Enable `allow_member_directory_view = TRUE`: member sees ACTIVE only & sensitive admin fields masked
    await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      tx.query(
        `UPDATE public.tenant_settings SET allow_member_directory_view = TRUE WHERE tenant_id = $1`,
        [tenantAlpha.id],
      ),
    );
    await txManager.withVerifiedMemberTransaction(memberCtx, async (tx) => {
      const memberList = await membershipRepo.listWorkspaceMembers(tx, {
        tenantId: tenantAlpha.id,
        limit: 50,
      });
      expect(memberList.every((m) => m.status === 'ACTIVE')).toBe(true);
      expect(memberList.every((m) => m.statusReason === null && m.employeeCode === null)).toBe(true);

      const suspProbe = await membershipRepo.listWorkspaceMembers(tx, {
        tenantId: tenantAlpha.id,
        status: 'SUSPENDED',
      });
      expect(suspProbe).toHaveLength(0);
    });

    // 2. Multi-tenant User U belongs to BOTH Alpha and Beta with 2 separate active sessions (`sidAlpha`, `sidBeta`).
    const multiEmail = 'multi.tenant@phase4d00.test';
    const multiUserId = await registerAndVerifyUser('Multi Tenant User', multiEmail);
    let multiAlphaMember!: TenantMembershipEntity;
    let multiBetaMember!: TenantMembershipEntity;

    await txManager.withVerifiedMemberTransaction(ownerCtx, async (tx) => {
      multiAlphaMember = await membershipRepo.createMembership(tx, {
        tenantId: tenantAlpha.id,
        userId: multiUserId,
        membershipType: 'INTERNAL',
        status: 'ACTIVE',
      });
      await rbacRepo.assignRoleToMembership(tx, {
        tenantId: tenantAlpha.id,
        membershipId: multiAlphaMember.id,
        roleId: alphaMemberRole.id,
      });
    });

    await txManager.withVerifiedMemberTransaction(
      { tenantId: tenantBeta.id, actorUserId: betaOwnerUserId, membershipId: betaOwnerMemberId, correlationId: CORR_ID },
      async (tx) => {
        multiBetaMember = await membershipRepo.createMembership(tx, {
          tenantId: tenantBeta.id,
          userId: multiUserId,
          membershipType: 'INTERNAL',
          status: 'ACTIVE',
        });
        await rbacRepo.assignRoleToMembership(tx, {
          tenantId: tenantBeta.id,
          membershipId: multiBetaMember.id,
          roleId: betaAdminRole.id,
        });
      },
    );

    const logA = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: multiEmail, password: USER_PW })
      .expect(200);
    const jarA = parseSetCookies(logA.headers['set-cookie']);
    const sidA: string = logA.body.data.sessionId;
    await request(app.getHttpServer())
      .post('/api/v1/auth/select-organization')
      .set('Cookie', buildCookieHeader(jarA))
      .set('X-CSRF-Token', jarA.ft360_csrf)
      .send({ targetOrganizationId: tenantAlpha.id })
      .expect(200);

    const logB = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: multiEmail, password: USER_PW })
      .expect(200);
    const jarB = parseSetCookies(logB.headers['set-cookie']);
    const sidB: string = logB.body.data.sessionId;
    const selB = await request(app.getHttpServer())
      .post('/api/v1/auth/select-organization')
      .set('Cookie', buildCookieHeader(jarB))
      .set('X-CSRF-Token', jarB.ft360_csrf)
      .send({ targetOrganizationId: tenantBeta.id })
      .expect(200);
    Object.assign(jarB, parseSetCookies(selB.headers['set-cookie']));

    // Warm Redis session caches via live requests to `/workspace/context`
    await request(app.getHttpServer()).get('/api/v1/workspace/context').set('Cookie', buildCookieHeader(jarA)).expect(200);
    await request(app.getHttpServer()).get('/api/v1/workspace/context').set('Cookie', buildCookieHeader(jarB)).expect(200);

    // Suspend Multi-User in Tenant Alpha + targeted `evictSessionCaches`
    const suspResult = await txManager.withVerifiedMemberTransaction(ownerCtx, (tx) =>
      membershipRepo.transitionMemberStatus(tx, {
        tenantId: tenantAlpha.id,
        targetMembershipId: multiAlphaMember.id,
        action: 'SUSPEND',
        reason: 'Temporary leave in Alpha org only',
        correlationId: CORR_ID,
      }),
    );
    expect(suspResult.currentStatus).toBe('SUSPENDED');
    expect(suspResult.evictedSessionIds).toContain(sidA);
    expect(suspResult.evictedSessionIds).not.toContain(sidB);

    await sessionCache.evictSessionCaches(suspResult.evictedSessionIds);

    // Verify Redis: `sess:{sidA}` was evicted, NOT tombstoned; `sess:{sidB}` untouched!
    expect(await sessionCache.isSessionTombstoned(sidA)).toBe(false);
    expect(await redisService.getAuthJson('sess', sidA)).toBeNull();

    // Session A lost Alpha access (401 after unbinding) YET global auth session `/auth/me` & Tenant Beta remain operational!
    await request(app.getHttpServer()).get('/api/v1/workspace/context').set('Cookie', buildCookieHeader(jarA)).expect(401);
    const meA = await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', buildCookieHeader(jarA)).expect(200);
    expect(meA.body.data.activeOrganization).toBeNull();
    expect(meA.body.data.organizations.map((o: { tenantId: string }) => o.tenantId)).toEqual([tenantBeta.id]);

    // Session B in Tenant Beta keeps working 200 OK completely uninterrupted!
    const betaCtxRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/context')
      .set('Cookie', buildCookieHeader(jarB))
      .expect(200);
    expect(betaCtxRes.body.data.tenantId).toBe(tenantBeta.id);

    // Layer 2 PG Tenant Status Validation: suspend Tenant Beta directly in PG (without touching Redis) ->
    // `fn_auth_validate_session` returns active_tenant_status = 'SUSPENDED' AND `/workspace/context` immediately denies (403 TENANT_SUSPENDED_OR_INACTIVE)!
    const betaMigratorPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await betaMigratorPool.query(`UPDATE public.tenants SET status = 'SUSPENDED' WHERE id = $1`, [tenantBeta.id]);
      const validated = await authRepo.validateSessionInDb(sidB, null, multiUserId);
      expect(validated?.activeTenantStatus).toBe('SUSPENDED');

      const suspHttp = await request(app.getHttpServer())
        .get('/api/v1/workspace/context')
        .set('Cookie', buildCookieHeader(jarB))
        .expect(403);
      expect(suspHttp.body.error.code).toBe('TENANT_SUSPENDED_OR_INACTIVE');
      // Verify JwtAuthGuard evicted/refused to cache suspended tenant in Redis
      const cachedB = await sessionCache.getCachedSession(sidB);
      expect(cachedB?.activeTenantId).toBeNull();

      // Redis Outage Fallback: when Redis fails completely, live PG session + tenant status check STILL denies (403 TENANT_SUSPENDED_OR_INACTIVE) — zero bypass!
      const getSpy = jest.spyOn(redisService, 'getAuthJson').mockRejectedValue(new Error('Simulated Redis outage'));
      const setSpy = jest.spyOn(redisService, 'setAuthJson').mockRejectedValue(new Error('Simulated Redis outage'));
      try {
        const offlineSusp = await request(app.getHttpServer())
          .get('/api/v1/workspace/context')
          .set('Cookie', buildCookieHeader(jarB))
          .expect(403);
        expect(offlineSusp.body.error.code).toBe('TENANT_SUSPENDED_OR_INACTIVE');
      } finally {
        getSpy.mockRestore();
        setSpy.mockRestore();
      }
    } finally {
      await betaMigratorPool.query(`UPDATE public.tenants SET status = 'ACTIVE' WHERE id = $1`, [tenantBeta.id]);
      await betaMigratorPool.end();
    }

    // 3. Cross-tenant membership access & forged SECURITY DEFINER context rejected (42501)
    const crossBetaCtx = {
      tenantId: tenantBeta.id,
      actorUserId: betaOwnerUserId,
      membershipId: betaOwnerMemberId,
      correlationId: CORR_ID,
    };
    await expect(
      txManager.withVerifiedMemberTransaction(crossBetaCtx, (tx) =>
        membershipRepo.listWorkspaceMembers(tx, { tenantId: tenantAlpha.id }),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      txManager.withVerifiedMemberTransaction(crossBetaCtx, (tx) =>
        membershipRepo.getWorkspaceMemberDetail(tx, tenantAlpha.id, alphaMemberId),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      txManager.withVerifiedMemberTransaction(crossBetaCtx, (tx) =>
        membershipRepo.transitionMemberStatus(tx, {
          tenantId: tenantAlpha.id,
          targetMembershipId: alphaMemberId,
          action: 'SUSPEND',
          reason: 'Cross-tenant attack attempt',
          correlationId: CORR_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      txManager.withVerifiedMemberTransaction(crossBetaCtx, (tx) =>
        rbacRepo.replaceMemberRolesViaRoutine(tx, {
          tenantId: tenantAlpha.id,
          targetMembershipId: alphaMemberId,
          roleIds: [alphaMemberRole.id],
          correlationId: CORR_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Unscoped actor passing valid tenant_id without verified tenant GUC context fails (42501)
    await expect(
      txManager.withAuthenticatedUserTransaction(alphaOwnerUserId, (tx) =>
        membershipRepo.listWorkspaceMembers(tx, { tenantId: tenantAlpha.id }),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Revoked membership returns 403 TENANT_MEMBERSHIP_INACTIVE when session still bound to revoked membership
    const revPool = new Pool({ connectionString: config.database.migratorUrl, max: 1 });
    try {
      await revPool.query(`UPDATE public.tenant_memberships SET status = 'REVOKED' WHERE id = $1`, [multiBetaMember.id]);
      const revHttp = await request(app.getHttpServer())
        .get('/api/v1/workspace/context')
        .set('Cookie', buildCookieHeader(jarB))
        .expect(403);
      expect(revHttp.body.error.code).toBe('TENANT_MEMBERSHIP_INACTIVE');
    } finally {
      await revPool.query(`UPDATE public.tenant_memberships SET status = 'ACTIVE' WHERE id = $1`, [multiBetaMember.id]);
      await revPool.end();
    }
  }, 60_000);
});
