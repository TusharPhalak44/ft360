import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  DeleteRoleResponsePayload,
  PermissionEntity,
  RoleDetailPayload,
  RoleEntity,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import { isValidUuid } from '../../common/uuid.util';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { RbacRepository } from '../foundation-db/rbac.repository';
import { TenantAuditService } from '../tenant-audit/tenant-audit.service';
import type { CreateRoleDto, UpdateRoleDto } from './roles.dto';

interface PgErrorShape {
  code?: string;
  message?: string;
}

@Injectable()
export class RolesService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly rbacRepo: RbacRepository,
    private readonly auditService: TenantAuditService,
  ) {}

  async listAssignablePermissions(ctx: VerifiedTenantContext): Promise<PermissionEntity[]> {
    return this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.rbacRepo.listAssignablePermissions(tx),
    );
  }

  async listRoles(ctx: VerifiedTenantContext): Promise<RoleEntity[]> {
    return this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.rbacRepo.listRoles(tx, ctx.tenantId),
    );
  }

  async getRoleDetail(ctx: VerifiedTenantContext, roleId: string): Promise<RoleDetailPayload> {
    if (!isValidUuid(roleId)) {
      throw new BadRequestException({
        code: 'INVALID_ROLE_ID',
        message: 'Role ID must be a valid UUID.',
      });
    }
    const normalizedId = roleId.trim().toLowerCase();

    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const role = await this.rbacRepo.findRoleById(tx, ctx.tenantId, normalizedId);
      if (!role) {
        throw new NotFoundException({
          code: 'ROLE_NOT_FOUND',
          message: 'Role not found in the active organization.',
        });
      }
      const [permissions, usage] = await Promise.all([
        this.rbacRepo.listRolePermissions(tx, ctx.tenantId, normalizedId),
        this.rbacRepo.getRoleUsageCounts(tx, ctx.tenantId, normalizedId),
      ]);
      return { ...role, permissions, usage };
    });
  }

  async createCustomRole(
    ctx: VerifiedTenantContext,
    dto: CreateRoleDto,
  ): Promise<RoleDetailPayload> {
    const normalizedSlug = dto.slug.trim().toLowerCase();
    const requestedPermissionIds = Array.from(
      new Set((dto.permissionIds ?? []).map((id) => id.trim().toLowerCase())),
    );

    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
        const assignable = await this.rbacRepo.listAssignablePermissions(tx);
        const assignableById = new Map(assignable.map((p) => [p.id.toLowerCase(), p]));

        for (const permId of requestedPermissionIds) {
          if (!assignableById.has(permId)) {
            throw new UnprocessableEntityException({
              code: 'INVALID_PERMISSION_SELECTION',
              message: `Permission "${permId}" is not assignable to tenant roles.`,
            });
          }
        }

        const role = await this.rbacRepo.createRole(tx, {
          tenantId: ctx.tenantId,
          slug: normalizedSlug,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          isSystemRole: false,
          dataAccessScope: dto.dataAccessScope ?? 'OWN',
        });

        for (const permId of requestedPermissionIds) {
          await this.rbacRepo.grantPermissionToRole(tx, {
            tenantId: ctx.tenantId,
            roleId: role.id,
            permissionId: permId,
          });
        }

        const [permissions, usage] = await Promise.all([
          this.rbacRepo.listRolePermissions(tx, ctx.tenantId, role.id),
          this.rbacRepo.getRoleUsageCounts(tx, ctx.tenantId, role.id),
        ]);

        await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_ROLE_CREATED',
          resourceType: 'ROLE_ASSIGNMENT',
          resourceId: role.id,
          afterState: {
            slug: role.slug,
            name: role.name,
            dataAccessScope: role.dataAccessScope,
            permissionCodes: permissions.map((p) => p.code),
          },
        });

        return { ...role, permissions, usage };
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async updateCustomRole(
    ctx: VerifiedTenantContext,
    roleId: string,
    dto: UpdateRoleDto,
  ): Promise<RoleDetailPayload> {
    if (!isValidUuid(roleId)) {
      throw new BadRequestException({
        code: 'INVALID_ROLE_ID',
        message: 'Role ID must be a valid UUID.',
      });
    }
    const normalizedId = roleId.trim().toLowerCase();

    if (
      dto.name === undefined &&
      dto.description === undefined &&
      dto.dataAccessScope === undefined &&
      dto.permissionIds === undefined
    ) {
      throw new BadRequestException({
        code: 'EMPTY_ROLE_UPDATE',
        message: 'At least one field or permissionIds must be provided.',
      });
    }

    const requestedPermissionIds =
      dto.permissionIds !== undefined
        ? Array.from(new Set(dto.permissionIds.map((id) => id.trim().toLowerCase())))
        : undefined;

    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
        const existing = await this.rbacRepo.findRoleById(tx, ctx.tenantId, normalizedId);
        if (!existing) {
          throw new NotFoundException({
            code: 'ROLE_NOT_FOUND',
            message: 'Role not found in the active organization.',
          });
        }

        if (existing.isSystemRole) {
          throw new ForbiddenException({
            code: 'SYSTEM_ROLE_IMMUTABLE',
            message: 'Protected system roles cannot be modified.',
          });
        }

        const beforePermissions = await this.rbacRepo.listRolePermissions(
          tx,
          ctx.tenantId,
          normalizedId,
        );

        let updatedRole = existing;
        if (
          dto.name !== undefined ||
          dto.description !== undefined ||
          dto.dataAccessScope !== undefined
        ) {
          const res = await this.rbacRepo.updateRole(tx, {
            tenantId: ctx.tenantId,
            roleId: normalizedId,
            name: dto.name,
            description:
              dto.description === undefined ? undefined : dto.description?.trim() || null,
            dataAccessScope: dto.dataAccessScope,
          });
          if (res) {
            updatedRole = res;
          }
        }

        if (requestedPermissionIds !== undefined) {
          const assignable = await this.rbacRepo.listAssignablePermissions(tx);
          const assignableIds = new Set(assignable.map((p) => p.id.toLowerCase()));
          for (const permId of requestedPermissionIds) {
            if (!assignableIds.has(permId)) {
              throw new UnprocessableEntityException({
                code: 'INVALID_PERMISSION_SELECTION',
                message: `Permission "${permId}" is not assignable to tenant roles.`,
              });
            }
          }

          const currentIds = new Set(beforePermissions.map((p) => p.id.toLowerCase()));
          const targetIds = new Set(requestedPermissionIds);

          // Insert additions first so triggers never observe a transient 0-admin permission window
          for (const permId of targetIds) {
            if (!currentIds.has(permId)) {
              await this.rbacRepo.grantPermissionToRole(tx, {
                tenantId: ctx.tenantId,
                roleId: normalizedId,
                permissionId: permId,
              });
            }
          }

          for (const permId of currentIds) {
            if (!targetIds.has(permId)) {
              await this.rbacRepo.revokePermissionFromRole(tx, ctx.tenantId, normalizedId, permId);
            }
          }
        }

        const [afterPermissions, usage] = await Promise.all([
          this.rbacRepo.listRolePermissions(tx, ctx.tenantId, normalizedId),
          this.rbacRepo.getRoleUsageCounts(tx, ctx.tenantId, normalizedId),
        ]);

        await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_ROLE_UPDATED',
          resourceType: 'ROLE_ASSIGNMENT',
          resourceId: normalizedId,
          beforeState: {
            name: existing.name,
            description: existing.description,
            dataAccessScope: existing.dataAccessScope,
            permissionCodes: beforePermissions.map((p) => p.code),
          },
          afterState: {
            name: updatedRole.name,
            description: updatedRole.description,
            dataAccessScope: updatedRole.dataAccessScope,
            permissionCodes: afterPermissions.map((p) => p.code),
          },
        });

        return { ...updatedRole, permissions: afterPermissions, usage };
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  async deleteCustomRole(
    ctx: VerifiedTenantContext,
    roleId: string,
  ): Promise<DeleteRoleResponsePayload> {
    if (!isValidUuid(roleId)) {
      throw new BadRequestException({
        code: 'INVALID_ROLE_ID',
        message: 'Role ID must be a valid UUID.',
      });
    }
    const normalizedId = roleId.trim().toLowerCase();

    try {
      return await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
        const existing = await this.rbacRepo.findRoleById(tx, ctx.tenantId, normalizedId);
        if (!existing) {
          throw new NotFoundException({
            code: 'ROLE_NOT_FOUND',
            message: 'Role not found in the active organization.',
          });
        }

        if (existing.isSystemRole) {
          throw new ForbiddenException({
            code: 'SYSTEM_ROLE_IMMUTABLE',
            message: 'Protected system roles cannot be deleted.',
          });
        }

        await this.rbacRepo.deleteRole(tx, ctx.tenantId, normalizedId);

        const auditLogId = await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_ROLE_DELETED',
          resourceType: 'ROLE_ASSIGNMENT',
          resourceId: normalizedId,
          beforeState: {
            slug: existing.slug,
            name: existing.name,
            dataAccessScope: existing.dataAccessScope,
          },
        });

        return {
          roleId: normalizedId,
          deleted: true,
          auditLogId,
        };
      });
    } catch (err) {
      this.rethrowMappedPgError(err);
    }
  }

  private rethrowMappedPgError(err: unknown): never {
    const pgErr = err as PgErrorShape | undefined;
    const msg = pgErr?.message ?? '';
    const code = pgErr?.code;

    if (msg.includes('LAST_TENANT_ADMIN_PROTECTED')) {
      throw new ConflictException({
        code: 'LAST_TENANT_ADMIN_PROTECTED',
        message: 'At least one active internal tenant administrator must remain.',
      });
    }

    if (msg.includes('ROLE_IN_USE')) {
      throw new ConflictException({
        code: 'ROLE_IN_USE',
        message: 'Role cannot be deleted while assigned to members or invitations.',
      });
    }

    if (msg.includes('INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN')) {
      throw new UnprocessableEntityException({
        code: 'INTERNAL_MEMBERSHIP_REQUIRED_FOR_ADMIN',
        message: 'Administrative permissions cannot be added to a role used by external members.',
      });
    }

    if (code === '23505') {
      throw new ConflictException({
        code: 'ROLE_SLUG_CONFLICT',
        message: 'A role with this slug already exists in the active organization.',
      });
    }

    if (code === '42501') {
      const known = [
        'SYSTEM_ROLE_IMMUTABLE',
        'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE',
        'SYSTEM_ROLE_CREATION_FORBIDDEN',
        'GRANT_SUBSET_VIOLATION',
        'INSUFFICIENT_TENANT_PERMISSIONS',
      ];
      for (const errCode of known) {
        if (msg.includes(errCode)) {
          throw new ForbiddenException({
            code: errCode,
            message: msg.replace(/^[^:]+:\s*/, '') || 'Role operation forbidden.',
          });
        }
      }
    }

    throw err;
  }
}
