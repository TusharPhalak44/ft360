import { Logger, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { JwtAuthGuard, type RequestWithAuthSession } from '../../src/common/jwt-auth.guard';
import type { RedisService } from '../../src/cache/redis.service';
import { loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import type { DatabasePoolService } from '../../src/database/database-pool.service';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { AuthRepository } from '../../src/modules/auth/auth.repository';
import { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';

const UUID_USER = '0195f3a2-7c40-7b12-9a10-4e8d21b90001';
const UUID_SESSION = '0195f3a2-7c40-7b12-9a10-4e8d21b90002';
const UUID_FAMILY = '0195f3a2-7c40-7b12-9a10-4e8d21b90003';
const UUID_TENANT = '0195f3a2-7c40-7b12-9a10-4e8d21b90004';
const UUID_MEMBER = '0195f3a2-7c40-7b12-9a10-4e8d21b90005';
const UUID_ROLE = '0195f3a2-7c40-7b12-9a10-4e8d21b90006';

const testConfig: AppEnvConfig = loadAppConfig({
  NODE_ENV: 'test',
  DATABASE_MIGRATOR_URL: 'postgresql://ft360_migrator:pw1@localhost:5434/ft360_dev',
  DATABASE_APP_URL: 'postgresql://ft360_app:pw2@localhost:5434/ft360_dev',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
  AUTH_JWT_SECRET: 'unit-test-access-secret-minimum-32-chars!!',
});

function buildHttpCtx(req: Partial<RequestWithAuthSession>): ExecutionContext {
  const res = {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
  };
  return {
    getHandler: jest.fn(),
    getClass: jest.fn(),
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
}

describe('Phase 4 Stage 4D-00 — Session Guard, Targeted Cache Eviction & Repositories Unit Tests', () => {
  it('RedisSessionCacheService.evictSessionCaches removes only `sess` keys without tombstoning and degrades safely when Redis fails', async () => {
    const deleteAuthKeys = jest.fn().mockResolvedValue(undefined);
    const setAuthJson = jest.fn().mockResolvedValue(undefined);
    const redis = { deleteAuthKeys, setAuthJson } as unknown as RedisService;
    const cache = new RedisSessionCacheService(redis, testConfig);

    await cache.evictSessionCaches([UUID_SESSION, '  ', UUID_FAMILY]);
    expect(deleteAuthKeys).toHaveBeenCalledWith('sess', [UUID_SESSION, UUID_FAMILY]);
    expect(setAuthJson).not.toHaveBeenCalled();

    // Redis outage fallback logs warning cleanly without throwing
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const failingRedis = {
        deleteAuthKeys: jest.fn().mockRejectedValue(new Error('Redis offline')),
      } as unknown as RedisService;
      const offlineCache = new RedisSessionCacheService(failingRedis, testConfig);
      await expect(offlineCache.evictSessionCaches([UUID_SESSION])).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[REDIS_UNAVAILABLE_FALLBACK_PG]'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('JwtAuthGuard evicts Redis tenant cache and caches NULL tenant binding when PG reports SUSPENDED tenant or REVOKED membership', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const evictSessionCache = jest.fn().mockResolvedValue(undefined);
    const cacheActiveSession = jest.fn().mockResolvedValue(undefined);
    const sessionCache = {
      isSessionTombstoned: jest.fn().mockResolvedValue(false),
      tombstoneSessions: jest.fn().mockResolvedValue(undefined),
      evictSessionCache,
      cacheActiveSession,
    } as unknown as RedisSessionCacheService;

    const tokenService = new TokenService(testConfig);
    const jwt = tokenService.signAccessToken({
      userId: UUID_USER,
      sessionId: UUID_SESSION,
      activeTenantId: UUID_TENANT,
      activeMembershipId: UUID_MEMBER,
      isPlatformSuperAdmin: false,
    });

    const authRepo = {
      validateSessionInDb: jest
        .fn()
        .mockResolvedValueOnce({
          sessionId: UUID_SESSION,
          familyId: UUID_FAMILY,
          userId: UUID_USER,
          activeTenantId: UUID_TENANT,
          activeMembershipId: UUID_MEMBER,
          idleExpiresAtEpochMs: Date.now() + 60_000,
          expiresAtEpochMs: Date.now() + 300_000,
          revokedAt: null,
          userStatus: 'ACTIVE',
          userEmailVerified: true,
          isPlatformSuperAdmin: false,
          csrfValid: true,
          activeTenantStatus: 'SUSPENDED',
          activeMembershipStatus: 'ACTIVE',
        })
        .mockResolvedValueOnce({
          sessionId: UUID_SESSION,
          familyId: UUID_FAMILY,
          userId: UUID_USER,
          activeTenantId: UUID_TENANT,
          activeMembershipId: UUID_MEMBER,
          idleExpiresAtEpochMs: Date.now() + 60_000,
          expiresAtEpochMs: Date.now() + 300_000,
          revokedAt: null,
          userStatus: 'ACTIVE',
          userEmailVerified: true,
          isPlatformSuperAdmin: false,
          csrfValid: true,
          activeTenantStatus: 'ACTIVE',
          activeMembershipStatus: 'REVOKED',
        }),
    } as unknown as AuthRepository;

    const guard = new JwtAuthGuard(reflector, tokenService, sessionCache, authRepo);

    // 1. SUSPENDED tenant: evicts cache, writes null tenant binding to cache, preserves activeTenantId on req for TenantMembershipGuard 403
    const req1: Partial<RequestWithAuthSession> = {
      headers: { authorization: `Bearer ${jwt}` },
    };
    await expect(guard.canActivate(buildHttpCtx(req1))).resolves.toBe(true);
    expect(evictSessionCache).toHaveBeenCalledTimes(1);
    expect(cacheActiveSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: UUID_SESSION,
        activeTenantId: null,
        activeMembershipId: null,
      }),
    );

    // 2. REVOKED membership: evicts cache and refuses to cache invalid membership
    const req2: Partial<RequestWithAuthSession> = {
      headers: { authorization: `Bearer ${jwt}` },
    };
    await expect(guard.canActivate(buildHttpCtx(req2))).resolves.toBe(true);
    expect(evictSessionCache).toHaveBeenCalledTimes(2);
    expect(cacheActiveSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        activeTenantId: null,
        activeMembershipId: null,
      }),
    );
  });

  it('AuthRepository.validateSessionInDb queries 14-column fn_auth_validate_session including tenant and membership statuses', async () => {
    const query = jest.fn().mockResolvedValue({
      rows: [
        {
          session_id: UUID_SESSION,
          family_id: UUID_FAMILY,
          user_id: UUID_USER,
          active_tenant_id: UUID_TENANT,
          active_membership_id: UUID_MEMBER,
          idle_expires_at: new Date(Date.now() + 60_000).toISOString(),
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          revoked_at: null,
          user_status: 'ACTIVE',
          user_email_verified: true,
          is_platform_super_admin: false,
          csrf_valid: true,
          active_tenant_status: 'ACTIVE',
          active_membership_status: 'SUSPENDED',
        },
      ],
    });
    const txManager = {
      withAuthenticatedUserTransaction: jest.fn((_uid, work: (tx: QueryExecutor) => unknown) =>
        work({ query } as unknown as QueryExecutor),
      ),
    } as unknown as TenantTransactionManager;
    const repo = new AuthRepository({} as DatabasePoolService, txManager);

    const validated = await repo.validateSessionInDb(UUID_SESSION, null, UUID_USER);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('active_tenant_status, active_membership_status'),
      [UUID_SESSION, null],
    );
    expect(validated?.activeTenantStatus).toBe('ACTIVE');
    expect(validated?.activeMembershipStatus).toBe('SUSPENDED');
  });

  it('TenantMembershipRepository & RbacRepository execute Stage 4D-00 SQL contracts cleanly', async () => {
    const now = new Date().toISOString();
    const tx = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              id: UUID_MEMBER,
              tenant_id: UUID_TENANT,
              user_id: UUID_USER,
              membership_type: 'INTERNAL',
              status: 'SUSPENDED',
              is_primary_owner: false,
              job_title: 'Analyst',
              employee_code: 'EMP-1',
              invited_by_user_id: null,
              joined_at: now,
              suspended_at: now,
              revoked_at: null,
              status_reason: 'Leave of absence',
              created_at: now,
              updated_at: now,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [{ evicted: [UUID_SESSION] }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              assignment_count: '2',
              pending_invitation_count: '1',
              total_invitation_count: '3',
            },
          ],
        }),
    } as unknown as QueryExecutor;

    const membershipRepo = new TenantMembershipRepository({} as DatabasePoolService);
    const updated = await membershipRepo.updateMembershipStatus(
      tx,
      UUID_TENANT,
      UUID_MEMBER,
      'SUSPENDED',
      'Leave of absence',
    );
    expect(updated?.isPrimaryOwner).toBe(false);
    expect(updated?.statusReason).toBe('Leave of absence');
    expect(updated?.suspendedAt).toBe(now);

    const evicted = await membershipRepo.evictMemberSessionsInTenant(tx, UUID_TENANT, UUID_MEMBER);
    expect(evicted).toEqual([UUID_SESSION]);

    const rbacRepo = new RbacRepository();
    const usage = await rbacRepo.getRoleUsageCounts(tx, UUID_TENANT, UUID_ROLE);
    expect(usage).toEqual({
      roleId: UUID_ROLE,
      assignmentCount: 2,
      pendingInvitationCount: 1,
      totalInvitationCount: 3,
    });

    const replaceTx = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              membership_id: UUID_MEMBER,
              assigned_role_ids: [UUID_ROLE],
              audit_log_id: UUID_FAMILY,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              membership_id: UUID_MEMBER,
              assigned_role_ids: [UUID_ROLE],
              audit_log_id: null,
            },
          ],
        }),
    } as unknown as QueryExecutor;

    const replaced = await rbacRepo.replaceMemberRolesViaRoutine(replaceTx, {
      tenantId: UUID_TENANT,
      targetMembershipId: UUID_MEMBER,
      roleIds: [UUID_ROLE],
      reason: 'Quarterly access review',
      correlationId: UUID_SESSION,
    });
    expect(replaced).toEqual({
      membershipId: UUID_MEMBER,
      assignedRoleIds: [UUID_ROLE],
      auditLogId: UUID_FAMILY,
    });

    await expect(
      rbacRepo.replaceMemberRolesViaRoutine(replaceTx, {
        tenantId: UUID_TENANT,
        targetMembershipId: UUID_MEMBER,
        roleIds: [UUID_ROLE],
        correlationId: UUID_SESSION,
      }),
    ).rejects.toThrow('fn_tenant_replace_member_roles returned without audit_log_id');
  });
});
