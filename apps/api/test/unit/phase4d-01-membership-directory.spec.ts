import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type {
  RoleEntity,
  TenantMemberDetailPayload,
  TenantMemberDirectoryItem,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import type { RequestWithAuthSession } from '../../src/common/jwt-auth.guard';
import type { RequestWithVerifiedTenant } from '../../src/common/tenant-membership.guard';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import type { AuthRepository } from '../../src/modules/auth/auth.repository';
import type { RbacRepository } from '../../src/modules/foundation-db/rbac.repository';
import type { TenantMembershipRepository } from '../../src/modules/foundation-db/tenant-membership.repository';
import { PlatformBoundaryController } from '../../src/modules/platform-boundary/platform-boundary.controller';
import type { PlatformBoundaryRepository } from '../../src/modules/platform-boundary/platform-boundary.repository';
import { PlatformBoundaryService } from '../../src/modules/platform-boundary/platform-boundary.service';
import { TenantMembershipsController } from '../../src/modules/tenant-memberships/tenant-memberships.controller';
import { ListWorkspaceMembersQueryDto } from '../../src/modules/tenant-memberships/tenant-memberships.dto';
import { TenantMembershipsService } from '../../src/modules/tenant-memberships/tenant-memberships.service';
import { WorkspaceBoundaryController } from '../../src/modules/workspace-boundary/workspace-boundary.controller';
import type { WorkspaceBoundaryRepository } from '../../src/modules/workspace-boundary/workspace-boundary.repository';
import { WorkspaceBoundaryService } from '../../src/modules/workspace-boundary/workspace-boundary.service';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const ACTOR_USER_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const TARGET_MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91506';
const ROLE_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91707';
const CORRELATION_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';

const mockContext: VerifiedTenantContext = {
  tenantId: TENANT_ID,
  actorUserId: ACTOR_USER_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORRELATION_ID,
};

function createMockTxManager(): TenantTransactionManager {
  const fakeTx = {} as QueryExecutor;
  return {
    withVerifiedMemberTransaction: jest.fn(
      async (
        ctx: VerifiedTenantContext,
        fn: (tx: QueryExecutor, verifiedMembershipId: string) => Promise<unknown>,
      ) => fn(fakeTx, ctx.membershipId!),
    ),
    withPlatformAdminTransaction: jest.fn(
      async (_actorUserId: string, fn: (tx: QueryExecutor) => Promise<unknown>) => fn(fakeTx),
    ),
  } as unknown as TenantTransactionManager;
}

function makeDirectoryItem(
  overrides: Partial<TenantMemberDirectoryItem> = {},
): TenantMemberDirectoryItem {
  return {
    membershipId: TARGET_MEMBERSHIP_ID,
    tenantId: TENANT_ID,
    userId: '0195f3a2-7c40-7b12-9a10-4e8d21b91102',
    email: 'member@acme.example',
    fullName: 'Alice Member',
    membershipType: 'INTERNAL',
    status: 'ACTIVE',
    jobTitle: 'Product Engineer',
    employeeCode: 'EMP-002',
    isPrimaryOwner: false,
    roles: [
      {
        id: ROLE_ID,
        slug: 'member',
        name: 'Member',
        isSystemRole: true,
      },
    ],
    joinedAt: '2026-12-01T10:00:00.000Z',
    suspendedAt: null,
    revokedAt: null,
    statusReason: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 4 Stage 4D-01 Unit Suite — Boundary Extraction & Membership Directory', () => {
  describe('1. ListWorkspaceMembersQueryDto Validation', () => {
    it('accepts valid filter and pagination parameters', async () => {
      const dto = plainToInstance(ListWorkspaceMembersQueryDto, {
        status: 'ACTIVE',
        roleId: ROLE_ID,
        membershipType: 'INTERNAL',
        search: 'alice',
        limit: '25',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.limit).toBe(25);
    });

    it('rejects invalid status, membershipType, roleId, and out-of-range limit', async () => {
      const dto = plainToInstance(ListWorkspaceMembersQueryDto, {
        status: 'DELETED',
        roleId: 'not-a-uuid',
        membershipType: 'EXTERNAL',
        limit: 500,
      });
      const errors = await validate(dto);
      const props = errors.map((e) => e.property);
      expect(props).toEqual(
        expect.arrayContaining(['status', 'roleId', 'membershipType', 'limit']),
      );
    });
  });

  describe('2. WorkspaceBoundaryService & Controller Delegation', () => {
    it('assembles workspace context from repository without controller SQL', async () => {
      const txManager = createMockTxManager();
      const workspaceRepo = {
        getWorkspaceOrganizationContext: jest.fn().mockResolvedValue({
          tenant_id: TENANT_ID,
          tenant_slug: 'acme-corp',
          tenant_display_name: 'Acme Corp',
          tenant_status: 'ACTIVE',
          membership_type: 'INTERNAL',
          membership_status: 'ACTIVE',
        }),
      } as unknown as WorkspaceBoundaryRepository;
      const rbacRepo = {
        listEffectivePermissionsForMembership: jest.fn().mockResolvedValue([
          { code: 'tenant:members:read' },
          { code: 'tenant:members:manage' },
        ]),
        listRoles: jest.fn().mockResolvedValue([]),
      } as unknown as RbacRepository;
      const authRepo = {
        listAuditLogsInScope: jest.fn().mockResolvedValue([]),
      } as unknown as AuthRepository;

      const service = new WorkspaceBoundaryService(
        txManager,
        workspaceRepo,
        rbacRepo,
        authRepo,
      );
      const controller = new WorkspaceBoundaryController(service);

      const result = await controller.getWorkspaceContext({
        tenantContext: mockContext,
      } as RequestWithAuthSession);

      expect(result.tenantId).toBe(TENANT_ID);
      expect(result.organization.tenantSlug).toBe('acme-corp');
      expect(result.effectivePermissions).toEqual([
        'tenant:members:read',
        'tenant:members:manage',
      ]);
      expect(result.isTenantAdmin).toBe(true);
    });

    it('throws NotFoundException if workspace organization context row is missing', async () => {
      const txManager = createMockTxManager();
      const workspaceRepo = {
        getWorkspaceOrganizationContext: jest.fn().mockResolvedValue(null),
      } as unknown as WorkspaceBoundaryRepository;
      const service = new WorkspaceBoundaryService(
        txManager,
        workspaceRepo,
        {} as RbacRepository,
        {} as AuthRepository,
      );

      await expect(service.getWorkspaceContext(mockContext)).rejects.toThrow(NotFoundException);
    });

    it('clamps audit log limit and returns RBAC posture via service', async () => {
      const txManager = createMockTxManager();
      const roles: RoleEntity[] = [
        {
          id: ROLE_ID,
          tenantId: TENANT_ID,
          slug: 'tenant_admin',
          name: 'Tenant Admin',
          description: null,
          isSystemRole: true,
          dataAccessScope: 'TENANT',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ];
      const rbacRepo = {
        listRoles: jest.fn().mockResolvedValue(roles),
      } as unknown as RbacRepository;
      const authRepo = {
        listAuditLogsInScope: jest.fn().mockResolvedValue([]),
      } as unknown as AuthRepository;

      const service = new WorkspaceBoundaryService(
        txManager,
        {} as WorkspaceBoundaryRepository,
        rbacRepo,
        authRepo,
      );
      const controller = new WorkspaceBoundaryController(service);

      await controller.listTenantAuthLogs({ tenantContext: mockContext } as RequestWithAuthSession, '9999');
      expect(authRepo.listAuditLogsInScope).toHaveBeenCalledWith(expect.anything(), 200);

      const posture = await controller.getRbacPosture({
        tenantContext: mockContext,
      } as RequestWithAuthSession);
      expect(posture).toEqual({ tenantId: TENANT_ID, roleCount: 1, roles });
    });
  });

  describe('3. PlatformBoundaryService & Controller Delegation', () => {
    it('maps platform overview metrics from repository and clamps audit limit', async () => {
      const txManager = createMockTxManager();
      const platformRepo = {
        getPlatformOverviewMetrics: jest.fn().mockResolvedValue({
          total_users: '12',
          active_users: '10',
          pending_users: '2',
          active_tenants: '4',
          active_sessions: '7',
        }),
      } as unknown as PlatformBoundaryRepository;
      const authRepo = {
        listAuditLogsInScope: jest.fn().mockResolvedValue([]),
      } as unknown as AuthRepository;

      const service = new PlatformBoundaryService(txManager, platformRepo, authRepo);
      const controller = new PlatformBoundaryController(service);

      const overview = await controller.getOverview({
        authSession: { userId: ACTOR_USER_ID },
      } as RequestWithAuthSession);

      expect(overview).toEqual({
        actorUserId: ACTOR_USER_ID,
        plane: 'PLATFORM_CONTROL_PLANE',
        metrics: {
          totalUsers: 12,
          activeUsers: 10,
          pendingUsers: 2,
          activeTenants: 4,
          activeSessions: 7,
        },
      });

      await controller.listPlatformAuthLogs(
        { authSession: { userId: ACTOR_USER_ID } } as RequestWithAuthSession,
        '-5',
      );
      expect(authRepo.listAuditLogsInScope).toHaveBeenCalledWith(expect.anything(), 1);
    });
  });

  describe('4. TenantMembershipsService & Controller', () => {
    it('lists workspace members with cursor pagination and nextCursor encoding', async () => {
      const txManager = createMockTxManager();
      const item1 = makeDirectoryItem({
        membershipId: '0195f3a2-7c40-7b12-9a10-4e8d21b91511',
        createdAt: '2026-12-03T10:00:00.000Z',
      });
      const item2 = makeDirectoryItem({
        membershipId: '0195f3a2-7c40-7b12-9a10-4e8d21b91512',
        createdAt: '2026-12-02T10:00:00.000Z',
      });
      const item3 = makeDirectoryItem({
        membershipId: '0195f3a2-7c40-7b12-9a10-4e8d21b91513',
        createdAt: '2026-12-01T10:00:00.000Z',
      });

      const membershipRepo = {
        listWorkspaceMembers: jest.fn().mockResolvedValue([item1, item2, item3]),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(txManager, membershipRepo);
      const controller = new TenantMembershipsController(service);

      const page = await controller.listWorkspaceMembers(
        { tenantContext: mockContext } as RequestWithVerifiedTenant,
        { limit: 2, search: '  alice  ' },
      );

      expect(membershipRepo.listWorkspaceMembers).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: TENANT_ID,
          search: 'alice',
          limit: 3,
        }),
      );
      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toBeTruthy();

      const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8'));
      expect(decoded).toEqual({
        createdAt: item2.createdAt,
        id: item2.membershipId,
      });
    });

    it('rejects malformed pagination cursor with BadRequestException(INVALID_CURSOR)', async () => {
      const txManager = createMockTxManager();
      const membershipRepo = {
        listWorkspaceMembers: jest.fn(),
      } as unknown as TenantMembershipRepository;
      const service = new TenantMembershipsService(txManager, membershipRepo);

      await expect(
        service.listWorkspaceMembers(mockContext, { cursor: 'not-valid-base64-json' }),
      ).rejects.toThrow(BadRequestException);

      const invalidCalendarCursor = Buffer.from(
        JSON.stringify({
          createdAt: '2026-02-30T00:00:00.000000Z',
          id: TARGET_MEMBERSHIP_ID,
        }),
        'utf8',
      ).toString('base64url');
      await expect(
        service.listWorkspaceMembers(mockContext, { cursor: invalidCalendarCursor }),
      ).rejects.toThrow(BadRequestException);
      expect(membershipRepo.listWorkspaceMembers).not.toHaveBeenCalled();
    });

    it('maps PG 42501 MEMBER_DIRECTORY_RESTRICTED to ForbiddenException', async () => {
      const txManager = createMockTxManager();
      const pgError = Object.assign(
        new Error('MEMBER_DIRECTORY_RESTRICTED: workspace member directory visibility is restricted to administrators'),
        { code: '42501' },
      );
      const membershipRepo = {
        listWorkspaceMembers: jest.fn().mockRejectedValue(pgError),
        getWorkspaceMemberDetail: jest.fn().mockRejectedValue(pgError),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(txManager, membershipRepo);

      await expect(service.listWorkspaceMembers(mockContext, {})).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.getWorkspaceMemberDetail(mockContext, TARGET_MEMBERSHIP_ID),
      ).rejects.toThrow(ForbiddenException);
    });

    it('retrieves member detail and throws NotFoundException when missing', async () => {
      const txManager = createMockTxManager();
      const detail: TenantMemberDetailPayload = {
        ...makeDirectoryItem(),
        phoneE164: '+14155550199',
        invitedByUserId: ACTOR_USER_ID,
        effectivePermissions: ['tenant:members:read'],
      };
      const membershipRepo = {
        getWorkspaceMemberDetail: jest
          .fn()
          .mockResolvedValueOnce(detail)
          .mockResolvedValueOnce(null),
      } as unknown as TenantMembershipRepository;

      const service = new TenantMembershipsService(txManager, membershipRepo);
      const controller = new TenantMembershipsController(service);

      const res = await controller.getWorkspaceMemberDetail(
        { tenantContext: mockContext } as RequestWithVerifiedTenant,
        TARGET_MEMBERSHIP_ID,
      );
      expect(res).toEqual(detail);

      await expect(
        controller.getWorkspaceMemberDetail(
          { tenantContext: mockContext } as RequestWithVerifiedTenant,
          TARGET_MEMBERSHIP_ID,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws UnauthorizedException if controller is invoked without verified tenantContext', async () => {
      const controller = new TenantMembershipsController({} as TenantMembershipsService);

      await expect(
        controller.listWorkspaceMembers({} as RequestWithVerifiedTenant, {}),
      ).rejects.toThrow(UnauthorizedException);
      await expect(
        controller.getWorkspaceMemberDetail({} as RequestWithVerifiedTenant, TARGET_MEMBERSHIP_ID),
      ).rejects.toThrow(UnauthorizedException);
    });
  });
});
