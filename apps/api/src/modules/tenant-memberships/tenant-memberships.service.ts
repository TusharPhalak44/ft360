import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  TenantMemberDetailPayload,
  TenantMemberDirectoryItem,
  TenantMemberDirectoryPagePayload,
  UpdateMemberMetadataResponsePayload,
  UpdateMemberRolesResponsePayload,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import { extractClientIp, extractUserAgent } from '../../common/http-cookie.util';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import { isValidUuid } from '../../common/uuid.util';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { RbacRepository } from '../foundation-db/rbac.repository';
import { TenantMembershipRepository } from '../foundation-db/tenant-membership.repository';
import { TenantAuditService } from '../tenant-audit/tenant-audit.service';
import type {
  ListWorkspaceMembersQueryDto,
  ReplaceWorkspaceMemberRolesDto,
  UpdateWorkspaceMemberMetadataDto,
} from './tenant-memberships.dto';

interface DirectoryCursorPayload {
  createdAt: string;
  id: string;
}

interface PgErrorShape {
  code?: string;
  message?: string;
}

@Injectable()
export class TenantMembershipsService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly membershipRepo: TenantMembershipRepository,
    @Optional() private readonly rbacRepo?: RbacRepository,
    @Optional() private readonly auditService?: TenantAuditService,
  ) {}

  async listWorkspaceMembers(
    ctx: VerifiedTenantContext,
    query: ListWorkspaceMembersQueryDto,
  ): Promise<TenantMemberDirectoryPagePayload> {
    const decodedCursor = query.cursor ? this.decodeCursor(query.cursor) : null;
    const safeLimit = Math.min(100, Math.max(1, query.limit ?? 25));
    // fn_tenant_list_workspace_members clamps p_limit to [1, 100]
    const fetchLimit = safeLimit < 100 ? safeLimit + 1 : 100;
    const normalizedSearch = query.search?.trim() ? query.search.trim() : null;

    let rows: TenantMemberDirectoryItem[];
    try {
      rows = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        this.membershipRepo.listWorkspaceMembers(tx, {
          tenantId: ctx.tenantId,
          status: query.status ?? null,
          roleId: query.roleId ?? null,
          membershipType: query.membershipType ?? null,
          search: normalizedSearch,
          cursorCreatedAt: decodedCursor?.createdAt ?? null,
          cursorId: decodedCursor?.id ?? null,
          limit: fetchLimit,
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    const hasMore = safeLimit < 100 ? rows.length > safeLimit : rows.length === 100;
    const items = rows.slice(0, safeLimit);
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    const nextCursor =
      hasMore && lastItem
        ? this.encodeCursor({ createdAt: lastItem.createdAt, id: lastItem.membershipId })
        : null;

    return {
      items,
      nextCursor,
    };
  }

  async getWorkspaceMemberDetail(
    ctx: VerifiedTenantContext,
    membershipId: string,
  ): Promise<TenantMemberDetailPayload> {
    if (!isValidUuid(membershipId)) {
      throw new BadRequestException({
        code: 'INVALID_MEMBERSHIP_ID',
        message: 'Membership ID must be a valid UUID.',
      });
    }

    let detail: TenantMemberDetailPayload | null;
    try {
      detail = await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        this.membershipRepo.getWorkspaceMemberDetail(
          tx,
          ctx.tenantId,
          membershipId.trim().toLowerCase(),
        ),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }

    if (!detail) {
      throw new NotFoundException({
        code: 'MEMBERSHIP_NOT_FOUND',
        message: 'Workspace membership not found.',
      });
    }

    return detail;
  }

  async updateMemberMetadata(
    ctx: VerifiedTenantContext,
    membershipId: string,
    dto: UpdateWorkspaceMemberMetadataDto,
  ): Promise<UpdateMemberMetadataResponsePayload> {
    if (!isValidUuid(membershipId)) {
      throw new BadRequestException({
        code: 'INVALID_MEMBERSHIP_ID',
        message: 'Membership ID must be a valid UUID.',
      });
    }

    if (
      dto.jobTitle === undefined &&
      dto.employeeCode === undefined &&
      dto.membershipType === undefined
    ) {
      throw new BadRequestException({
        code: 'EMPTY_METADATA_UPDATE',
        message: 'At least one metadata field (jobTitle, employeeCode, membershipType) is required.',
      });
    }

    const normalizedId = membershipId.trim().toLowerCase();
    const normalizedJobTitle =
      dto.jobTitle === undefined ? undefined : dto.jobTitle?.trim() || null;
    const normalizedEmployeeCode =
      dto.employeeCode === undefined ? undefined : dto.employeeCode?.trim() || null;

    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
        const existing = await this.membershipRepo.lockMembershipForUpdate(
          tx,
          ctx.tenantId,
          normalizedId,
        );
        if (!existing) {
          throw new NotFoundException({
            code: 'MEMBERSHIP_NOT_FOUND',
            message: 'Workspace membership not found.',
          });
        }

        if (existing.status === 'REVOKED') {
          throw new UnprocessableEntityException({
            code: 'INVALID_MEMBERSHIP_STATUS_TRANSITION',
            message: 'Metadata cannot be updated for a revoked membership.',
          });
        }

        if (dto.membershipType !== undefined && dto.membershipType !== 'INTERNAL') {
          const holdsAdmin =
            existing.isPrimaryOwner ||
            (await this.membershipRepo.membershipHoldsProtectedAdminRole(
              tx,
              ctx.tenantId,
              normalizedId,
            ));
          if (holdsAdmin) {
            throw new UnprocessableEntityException({
              code: 'INVALID_ROLE_FOR_MEMBERSHIP_TYPE',
              message: 'Administrative or primary owner memberships must remain INTERNAL.',
            });
          }
        }

        const updated = await this.membershipRepo.updateMembershipMetadata(tx, {
          tenantId: ctx.tenantId,
          membershipId: normalizedId,
          jobTitle: normalizedJobTitle,
          employeeCode: normalizedEmployeeCode,
          membershipType: dto.membershipType,
        });

        const detail = await this.membershipRepo.getWorkspaceMemberDetail(
          tx,
          ctx.tenantId,
          normalizedId,
        );
        if (!detail || !updated) {
          throw new NotFoundException({
            code: 'MEMBERSHIP_NOT_FOUND',
            message: 'Workspace membership not found.',
          });
        }

        const auditLogId = this.auditService
          ? await this.auditService.recordTenantEvent(tx, ctx, {
              eventType: 'TENANT_MEMBER_UPDATED',
              resourceType: 'MEMBERSHIP',
              resourceId: normalizedId,
              reason: dto.reason?.trim() || null,
              beforeState: {
                jobTitle: existing.jobTitle,
                employeeCode: existing.employeeCode,
                membershipType: existing.membershipType,
              },
              afterState: {
                jobTitle: updated.jobTitle,
                employeeCode: updated.employeeCode,
                membershipType: updated.membershipType,
              },
            })
          : ctx.correlationId;

        return { membership: detail, auditLogId };
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async replaceMemberRoles(
    ctx: VerifiedTenantContext,
    membershipId: string,
    dto: ReplaceWorkspaceMemberRolesDto,
    req: RequestWithAuthSession,
  ): Promise<UpdateMemberRolesResponsePayload> {
    if (!isValidUuid(membershipId)) {
      throw new BadRequestException({
        code: 'INVALID_MEMBERSHIP_ID',
        message: 'Membership ID must be a valid UUID.',
      });
    }
    const normalizedId = membershipId.trim().toLowerCase();
    const roleIds = dto.roleIds.map((id) => id.trim().toLowerCase());

    if (!this.rbacRepo) {
      throw new Error('RbacRepository is required for replaceMemberRoles');
    }
    const rbacRepo = this.rbacRepo;
    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
        rbacRepo.replaceMemberRolesViaRoutine(tx, {
          tenantId: ctx.tenantId,
          targetMembershipId: normalizedId,
          roleIds,
          reason: dto.reason?.trim() || null,
          correlationId: ctx.correlationId,
          ipAddress: extractClientIp(req),
          userAgent: extractUserAgent(req),
        }),
      );
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  private encodeCursor(payload: DirectoryCursorPayload): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }

  private decodeCursor(rawCursor: string): DirectoryCursorPayload {
    try {
      const json = Buffer.from(rawCursor.trim(), 'base64url').toString('utf8');
      const parsed = JSON.parse(json) as Partial<DirectoryCursorPayload>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.createdAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(
          parsed.createdAt,
        ) ||
        Number.isNaN(Date.parse(parsed.createdAt)) ||
        !isValidUuid(parsed.id)
      ) {
        throw new Error('Invalid cursor structure');
      }
      const parsedDate = new Date(parsed.createdAt);
      if (
        parsed.createdAt.endsWith('Z') &&
        parsedDate.toISOString().slice(0, 10) !== parsed.createdAt.slice(0, 10)
      ) {
        throw new Error('Invalid calendar date in cursor');
      }
      return {
        createdAt: parsed.createdAt,
        id: parsed.id.trim().toLowerCase(),
      };
    } catch {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Invalid membership directory pagination cursor.',
      });
    }
  }

  private rethrowMappedPgError(err: unknown): never {
    const pgErr = err as PgErrorShape | undefined;
    const msg = pgErr?.message ?? '';
    const code = pgErr?.code;

    if (code === '22007' || code === '22008') {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Invalid membership directory pagination cursor.',
      });
    }
    if (code === '22023') {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: msg.replace(/^[^:]+:\s*/, '') || 'Invalid membership request.',
      });
    }
    if (code === 'P0002') {
      throw new NotFoundException({
        code: 'MEMBERSHIP_NOT_FOUND',
        message: 'Workspace membership not found.',
      });
    }
    if (code === '23503' || msg.includes('INVALID_ROLE_SELECTION')) {
      throw new UnprocessableEntityException({
        code: 'INVALID_ROLE_SELECTION',
        message: 'One or more roleIds do not belong to the active organization.',
      });
    }
    if (code === '23505') {
      throw new ConflictException({
        code: 'EMPLOYEE_CODE_CONFLICT',
        message: 'Employee code is already assigned to another member in this organization.',
      });
    }
    if (msg.includes('LAST_TENANT_ADMIN_PROTECTED')) {
      throw new ConflictException({
        code: 'LAST_TENANT_ADMIN_PROTECTED',
        message: 'At least one active internal tenant administrator must remain.',
      });
    }
    if (msg.includes('PRIMARY_OWNER_PROTECTED')) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_OWNER_PROTECTED',
        message: 'Primary Owner must retain an administrative role until ownership is transferred.',
      });
    }
    if (msg.includes('INVALID_MEMBERSHIP_STATUS_TRANSITION')) {
      throw new UnprocessableEntityException({
        code: 'INVALID_MEMBERSHIP_STATUS_TRANSITION',
        message: 'Roles can only be updated on ACTIVE memberships.',
      });
    }
    if (msg.includes('INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN')) {
      throw new UnprocessableEntityException({
        code: 'INVALID_ROLE_FOR_MEMBERSHIP_TYPE',
        message: 'External memberships cannot be assigned administrative roles.',
      });
    }
    if (code === '42501') {
      if (msg.includes('MEMBER_DIRECTORY_RESTRICTED')) {
        throw new ForbiddenException({
          code: 'MEMBER_DIRECTORY_RESTRICTED',
          message: 'Workspace member directory visibility is restricted to administrators.',
        });
      }
      if (msg.includes('GRANT_SUBSET_VIOLATION')) {
        throw new ForbiddenException({
          code: 'GRANT_SUBSET_VIOLATION',
          message: 'Caller cannot assign roles granting permissions they do not hold.',
        });
      }
      if (msg.includes('INSUFFICIENT_TENANT_PERMISSIONS')) {
        throw new ForbiddenException({
          code: 'INSUFFICIENT_TENANT_PERMISSIONS',
          message:
            'Access denied: you do not hold the required permissions in the active organization.',
        });
      }
      if (msg.includes('TENANT_MEMBERSHIP_DENIED')) {
        throw new ForbiddenException({
          code: 'TENANT_MEMBERSHIP_DENIED',
          message: 'Active verified membership in an operational tenant is required.',
        });
      }
      if (msg.includes('TENANT_CONTEXT_FORBIDDEN')) {
        throw new ForbiddenException({
          code: 'TENANT_CONTEXT_FORBIDDEN',
          message: 'Active verified tenant member context is required.',
        });
      }
    }
    throw err;
  }
}
