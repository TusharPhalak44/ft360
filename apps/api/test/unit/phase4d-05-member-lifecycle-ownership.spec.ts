import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { VerifiedTenantContext } from '@ft360/shared-types';
import type { RequestWithAuthSession } from '../../src/common/jwt-auth.guard';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import type { RedisSessionCacheService } from '../../src/modules/auth/session-cache.service';
import type { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import type { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';
import type { TenantAuditService } from '../../src/modules/tenant-audit/tenant-audit.service';
import {
  LeaveWorkspaceDto,
  TransferOwnershipDto,
  TransitionMemberStatusDto,
} from '../../src/modules/tenant-memberships/tenant-memberships.dto';
import { TenantMembershipsService } from '../../src/modules/tenant-memberships/tenant-memberships.service';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const ACTOR_USER_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const TARGET_MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91509';
const SESSION_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91777';
const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';

const mockCtx: VerifiedTenantContext = {
  tenantId: TENANT_ID,
  actorUserId: ACTOR_USER_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORR_ID,
};

const mockReq = {
  headers: {},
  socket: { remoteAddress: '127.0.0.1' },
} as unknown as RequestWithAuthSession;

function makeTxManager(): TenantTransactionManager {
  return {
    withVerifiedMemberTransaction: jest.fn(
      async (_ctx: VerifiedTenantContext, fn: (tx: QueryExecutor, mId: string) => Promise<unknown>) =>
        fn({} as QueryExecutor, MEMBERSHIP_ID),
    ),
  } as unknown as TenantTransactionManager;
}

describe('Phase 4 Stage 4D-05 Unit Suite — Member Lifecycle, Self-Leave & Ownership Transfer', () => {
  describe('1. DTO Validation', () => {
    it('validates TransitionMemberStatusDto, LeaveWorkspaceDto, and TransferOwnershipDto', async () => {
      const validStatus = plainToInstance(TransitionMemberStatusDto, {
        action: 'SUSPEND',
        reason: 'Policy review hold for 14 days',
      });
      expect(await validate(validStatus)).toHaveLength(0);

      const invalidStatus = plainToInstance(TransitionMemberStatusDto, {
        action: 'DEACTIVATE',
        reason: 'short',
      });
      const statusErrs = await validate(invalidStatus);
      expect(statusErrs.map((e) => e.property)).toEqual(
        expect.arrayContaining(['action', 'reason']),
      );

      const validTransfer = plainToInstance(TransferOwnershipDto, {
        targetMembershipId: TARGET_MEMBERSHIP_ID,
        confirmationSlug: '  ACME-CORP  ',
        reason: 'Transitioning primary owner to VP Engineering',
      });
      expect(await validate(validTransfer)).toHaveLength(0);
      expect(validTransfer.confirmationSlug).toBe('acme-corp');

      const validLeave = plainToInstance(LeaveWorkspaceDto, { reason: '  Moving teams  ' });
      expect(await validate(validLeave)).toHaveLength(0);
      expect(validLeave.reason).toBe('Moving teams');
    });
  });

  describe('2. Status Transitions & Single-Tenant Session Cache Eviction', () => {
    it('evicts single-tenant session caches without tombstoning global sessions', async () => {
      const membershipRepo = {
        transitionMemberStatus: jest.fn().mockResolvedValue({
          membershipId: TARGET_MEMBERSHIP_ID,
          previousStatus: 'ACTIVE',
          currentStatus: 'SUSPENDED',
          evictedSessionIds: [SESSION_ID],
          auditLogId: CORR_ID,
        }),
      } as unknown as TenantMembershipRepository;

      const sessionCache = {
        evictSessionCaches: jest.fn().mockResolvedValue(undefined),
        tombstoneSessions: jest.fn(),
      } as unknown as RedisSessionCacheService;

      const service = new TenantMembershipsService(
        makeTxManager(),
        membershipRepo,
        {} as RbacRepository,
        {} as TenantAuditService,
        sessionCache,
      );

      const res = await service.transitionMemberStatus(
        mockCtx,
        TARGET_MEMBERSHIP_ID,
        { action: 'SUSPEND', reason: 'Temporary leave of absence' },
        mockReq,
      );

      expect(res.currentStatus).toBe('SUSPENDED');
      expect(sessionCache.evictSessionCaches).toHaveBeenCalledWith([SESSION_ID]);
      expect(sessionCache.tombstoneSessions).not.toHaveBeenCalled();
    });

    it('maps CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS, PRIMARY_OWNER_TRANSFER_REQUIRED, and INVALID_MEMBERSHIP_STATUS_TRANSITION', async () => {
      const membershipRepo = {
        transitionMemberStatus: jest
          .fn()
          .mockRejectedValueOnce({ code: '22023', message: 'CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS' })
          .mockRejectedValueOnce({ code: '23514', message: 'PRIMARY_OWNER_TRANSFER_REQUIRED' })
          .mockRejectedValueOnce({ code: '23514', message: 'INVALID_MEMBERSHIP_STATUS_TRANSITION' }),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(makeTxManager(), membershipRepo);

      await expect(
        service.transitionMemberStatus(
          mockCtx,
          MEMBERSHIP_ID,
          { action: 'SUSPEND', reason: 'Self suspend attempt test' },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        service.transitionMemberStatus(
          mockCtx,
          TARGET_MEMBERSHIP_ID,
          { action: 'REVOKE', reason: 'Owner revoke attempt test' },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      await expect(
        service.transitionMemberStatus(
          mockCtx,
          TARGET_MEMBERSHIP_ID,
          { action: 'SUSPEND', reason: 'Repeated suspend attempt' },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });

  describe('3. Self-Leave Protections', () => {
    it('blocks primary owner self-leave and last internal admin self-leave', async () => {
      const membershipRepo = {
        lockMembershipForUpdate: jest
          .fn()
          .mockResolvedValueOnce({ id: MEMBERSHIP_ID, status: 'ACTIVE', isPrimaryOwner: true })
          .mockResolvedValueOnce({ id: MEMBERSHIP_ID, status: 'ACTIVE', isPrimaryOwner: false }),
        membershipHoldsProtectedAdminRole: jest.fn().mockResolvedValue(true),
        countActiveInternalAdmins: jest.fn().mockResolvedValue(1),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(makeTxManager(), membershipRepo);

      await expect(service.leaveWorkspace(mockCtx, {})).rejects.toBeInstanceOf(
        UnprocessableEntityException,
      );
      await expect(service.leaveWorkspace(mockCtx, {})).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('4. Ownership Transfer Validation & Error Mapping', () => {
    it('rejects confirmationSlug mismatch and maps PRIMARY_OWNER_REQUIRED & TARGET_MUST_BE_ACTIVE_INTERNAL_MEMBER', async () => {
      const membershipRepo = {
        getTenantSlugAndStatus: jest.fn().mockResolvedValue({ id: TENANT_ID, slug: 'acme', status: 'ACTIVE' }),
        transferPrimaryOwner: jest
          .fn()
          .mockRejectedValueOnce({ code: '42501', message: 'PRIMARY_OWNER_REQUIRED' })
          .mockRejectedValueOnce({ code: '22023', message: 'TARGET_MUST_BE_ACTIVE_INTERNAL_MEMBER' }),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(makeTxManager(), membershipRepo);

      await expect(
        service.transferOwnership(
          mockCtx,
          {
            targetMembershipId: TARGET_MEMBERSHIP_ID,
            confirmationSlug: 'wrong-slug',
            reason: 'Transferring workspace ownership',
          },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        service.transferOwnership(
          mockCtx,
          {
            targetMembershipId: TARGET_MEMBERSHIP_ID,
            confirmationSlug: 'acme',
            reason: 'Transferring workspace ownership',
          },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      await expect(
        service.transferOwnership(
          mockCtx,
          {
            targetMembershipId: TARGET_MEMBERSHIP_ID,
            confirmationSlug: 'acme',
            reason: 'Transferring workspace ownership',
          },
          mockReq,
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });
});
