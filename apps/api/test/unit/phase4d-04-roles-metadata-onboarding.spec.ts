import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PermissionEntity, RoleEntity, VerifiedTenantContext } from '@ft360/shared-types';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import type { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import type { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';
import { CreateRoleDto, UpdateRoleDto } from '../../src/modules/roles/roles.dto';
import { RolesService } from '../../src/modules/roles/roles.service';
import type { TenantAuditService } from '../../src/modules/tenant-audit/tenant-audit.service';
import type { TenantInvitationsService } from '../../src/modules/tenant-invitations/tenant-invitations.service';
import {
  ReplaceWorkspaceMemberRolesDto,
  UpdateWorkspaceMemberMetadataDto,
} from '../../src/modules/tenant-memberships/tenant-memberships.dto';
import { TenantMembershipsService } from '../../src/modules/tenant-memberships/tenant-memberships.service';
import { UpdateOnboardingStepDto } from '../../src/modules/tenant-onboarding/tenant-onboarding.dto';
import type { TenantOnboardingRepository } from '../../src/modules/tenant-onboarding/tenant-onboarding.repository';
import { TenantOnboardingService } from '../../src/modules/tenant-onboarding/tenant-onboarding.service';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const ACTOR_USER_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const ROLE_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91707';
const PERM_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91808';
const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';

const mockCtx: VerifiedTenantContext = {
  tenantId: TENANT_ID,
  actorUserId: ACTOR_USER_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORR_ID,
};

function makeTxManager(): TenantTransactionManager {
  return {
    withVerifiedMemberTransaction: jest.fn(
      async (_ctx: VerifiedTenantContext, fn: (tx: QueryExecutor, mId: string) => Promise<unknown>) =>
        fn({} as QueryExecutor, MEMBERSHIP_ID),
    ),
  } as unknown as TenantTransactionManager;
}

describe('Phase 4 Stage 4D-04 Unit Suite — Roles, Member Metadata & Onboarding Step 4', () => {
  describe('1. DTO Validation', () => {
    it('validates CreateRoleDto slug normalization and rejects invalid slugs/scopes', async () => {
      const valid = plainToInstance(CreateRoleDto, {
        slug: '  Sales_Lead_1  ',
        name: '  Sales Lead  ',
        dataAccessScope: 'TEAM',
        permissionIds: [PERM_ID],
      });
      expect(await validate(valid)).toHaveLength(0);
      expect(valid.slug).toBe('sales_lead_1');
      expect(valid.name).toBe('Sales Lead');

      const invalid = plainToInstance(CreateRoleDto, {
        slug: '1-bad-slug!',
        name: 'X',
        dataAccessScope: 'GLOBAL',
        permissionIds: ['not-a-uuid'],
      });
      const errs = await validate(invalid);
      expect(errs.map((e) => e.property)).toEqual(
        expect.arrayContaining(['slug', 'name', 'dataAccessScope', 'permissionIds']),
      );
    });

    it('validates UpdateWorkspaceMemberMetadataDto and ReplaceWorkspaceMemberRolesDto', async () => {
      const meta = plainToInstance(UpdateWorkspaceMemberMetadataDto, {
        jobTitle: '  Staff Engineer  ',
        employeeCode: '  EMP-42 ',
        membershipType: 'INTERNAL',
      });
      expect(await validate(meta)).toHaveLength(0);
      expect(meta.jobTitle).toBe('Staff Engineer');
      expect(meta.employeeCode).toBe('EMP-42');

      const badRoles = plainToInstance(ReplaceWorkspaceMemberRolesDto, {
        roleIds: [],
      });
      expect((await validate(badRoles)).map((e) => e.property)).toContain('roleIds');
    });

    it('validates nested invitations in UpdateOnboardingStepDto', async () => {
      const dto = plainToInstance(UpdateOnboardingStepDto, {
        expectedVersion: 3,
        invitations: [{ email: 'invalid-email', targetRoleId: 'bad-uuid' }],
      });
      const errs = await validate(dto);
      expect(errs.map((e) => e.property)).toContain('invitations');
    });
  });

  describe('2. RolesService Governance & PG Error Mapping', () => {
    const samplePerm: PermissionEntity = {
      id: PERM_ID,
      code: 'tenant:members:read',
      scopePlane: 'TENANT',
      moduleCode: 'M04',
      description: 'Read members',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const customRole: RoleEntity = {
      id: ROLE_ID,
      tenantId: TENANT_ID,
      slug: 'analyst',
      name: 'Analyst',
      description: null,
      isSystemRole: false,
      dataAccessScope: 'OWN',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    it('rejects unassignable/PLATFORM permission IDs during createCustomRole', async () => {
      const rbacRepo = {
        listAssignablePermissions: jest.fn().mockResolvedValue([samplePerm]),
      } as unknown as RbacRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const service = new RolesService(makeTxManager(), rbacRepo, auditService);

      await expect(
        service.createCustomRole(mockCtx, {
          slug: 'bad_role',
          name: 'Bad Role',
          permissionIds: ['0195f3a2-7c40-7b12-9a10-4e8d21b99999'],
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });

    it('blocks update and delete on system roles (403 SYSTEM_ROLE_IMMUTABLE)', async () => {
      const sysRole: RoleEntity = { ...customRole, slug: 'tenant_admin', isSystemRole: true };
      const rbacRepo = {
        findRoleById: jest.fn().mockResolvedValue(sysRole),
      } as unknown as RbacRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const service = new RolesService(makeTxManager(), rbacRepo, auditService);

      await expect(
        service.updateCustomRole(mockCtx, ROLE_ID, { name: 'Hacked' } as UpdateRoleDto),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.deleteCustomRole(mockCtx, ROLE_ID)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('maps ROLE_IN_USE and GRANT_SUBSET_VIOLATION cleanly', async () => {
      const rbacRepo = {
        findRoleById: jest.fn().mockResolvedValue(customRole),
        deleteRole: jest.fn().mockRejectedValue({ code: '23514', message: 'ROLE_IN_USE: busy' }),
        listAssignablePermissions: jest.fn().mockResolvedValue([samplePerm]),
        createRole: jest.fn().mockResolvedValue(customRole),
        grantPermissionToRole: jest
          .fn()
          .mockRejectedValue({ code: '42501', message: 'GRANT_SUBSET_VIOLATION: nope' }),
      } as unknown as RbacRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const service = new RolesService(makeTxManager(), rbacRepo, auditService);

      await expect(service.deleteCustomRole(mockCtx, ROLE_ID)).rejects.toBeInstanceOf(
        ConflictException,
      );
      await expect(
        service.createCustomRole(mockCtx, {
          slug: 'analyst',
          name: 'Analyst',
          permissionIds: [PERM_ID],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('3. TenantMembershipsService Metadata & Role Replacement', () => {
    it('rejects empty metadata PATCH and non-INTERNAL type on primary owner', async () => {
      const membershipRepo = {
        lockMembershipForUpdate: jest.fn().mockResolvedValue({
          id: MEMBERSHIP_ID,
          tenantId: TENANT_ID,
          userId: ACTOR_USER_ID,
          membershipType: 'INTERNAL',
          status: 'ACTIVE',
          isPrimaryOwner: true,
          jobTitle: null,
          employeeCode: null,
          invitedByUserId: null,
          joinedAt: null,
          suspendedAt: null,
          revokedAt: null,
          statusReason: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      } as unknown as TenantMembershipRepository;
      const rbacRepo = {} as RbacRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const service = new TenantMembershipsService(
        makeTxManager(),
        membershipRepo,
        rbacRepo,
        auditService,
      );

      await expect(service.updateMemberMetadata(mockCtx, MEMBERSHIP_ID, {})).rejects.toBeInstanceOf(
        BadRequestException,
      );

      await expect(
        service.updateMemberMetadata(mockCtx, MEMBERSHIP_ID, { membershipType: 'PARTNER' }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });

  describe('4. TenantOnboardingService Step 4 Validation & Atomicity', () => {
    it('rejects invitations on non-team-invites step and duplicate emails in batch', async () => {
      const repo = {} as TenantOnboardingRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const invitationsService = {} as TenantInvitationsService;
      const service = new TenantOnboardingService(
        repo,
        makeTxManager(),
        auditService,
        invitationsService,
      );

      await expect(
        service.updateStep(mockCtx, 'org-profile', {
          expectedVersion: 1,
          invitations: [{ email: 'a@example.com', targetRoleId: ROLE_ID }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        service.updateStep(mockCtx, 'team-invites', {
          expectedVersion: 1,
          invitations: [
            { email: 'dup@example.com', targetRoleId: ROLE_ID },
            { email: 'DUP@example.com', targetRoleId: ROLE_ID },
          ],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('aborts onboarding step update when an invitation in the batch fails', async () => {
      const repo = {
        getOnboardingState: jest.fn().mockResolvedValue({ version: 3 }),
        updateStep: jest.fn(),
      } as unknown as TenantOnboardingRepository;
      const auditService = { recordTenantEvent: jest.fn() } as unknown as TenantAuditService;
      const invitationsService = {
        issueInvitationInTransaction: jest
          .fn()
          .mockRejectedValue(new UnprocessableEntityException({ code: 'CANNOT_INVITE_SELF' })),
      } as unknown as TenantInvitationsService;
      const service = new TenantOnboardingService(
        repo,
        makeTxManager(),
        auditService,
        invitationsService,
      );

      await expect(
        service.updateStep(mockCtx, 'team-invites', {
          expectedVersion: 3,
          invitations: [{ email: 'self@example.com', targetRoleId: ROLE_ID }],
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(repo.updateStep).not.toHaveBeenCalled();
    });
  });
});
