import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  TenantMemberDetailPayload,
  TenantMemberDirectoryItem,
  TenantMemberDirectoryPagePayload,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import { isValidUuid } from '../../common/uuid.util';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { TenantMembershipRepository } from '../foundation-db/tenant-membership.repository';
import type { ListWorkspaceMembersQueryDto } from './tenant-memberships.dto';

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
    if (pgErr && (pgErr.code === '22007' || pgErr.code === '22008')) {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'Invalid membership directory pagination cursor.',
      });
    }
    if (pgErr && pgErr.code === '42501') {
      const msg = pgErr.message ?? '';
      if (msg.includes('MEMBER_DIRECTORY_RESTRICTED')) {
        throw new ForbiddenException({
          code: 'MEMBER_DIRECTORY_RESTRICTED',
          message: 'Workspace member directory visibility is restricted to administrators.',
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
