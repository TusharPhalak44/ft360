import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { EffectiveEntitlementsSnapshot } from '@ft360/shared-types';
import type { RequestWithVerifiedTenant } from '../../common/tenant-membership.guard';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { REQUIRED_MODULE_KEY } from './entitlement.decorators';

export interface RequestWithEntitlementSnapshot extends RequestWithVerifiedTenant {
  effectiveEntitlementsSnapshot?: EffectiveEntitlementsSnapshot;
}

/**
 * Enforces `@RequireModule(...)` checks against the workspace's authoritative
 * effective entitlements (PostgreSQL + version-checked Redis cache).
 *
 * Core Platform Exemption: routes without `@RequireModule(...)` metadata pass
 * through (existing platform/auth/catalog/workspace routes remain accessible).
 *
 * Execution order:
 *   JwtAuthGuard -> TenantMembershipGuard -> ModuleEntitlementGuard ->
 *   FeatureEntitlementGuard -> TenantPermissionGuard / TenantAdminGuard -> RLS.
 */
@Injectable()
export class ModuleEntitlementGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly txManager: TenantTransactionManager,
    private readonly evaluator: EntitlementEvaluationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredModule = this.reflector.getAllAndOverride<string>(REQUIRED_MODULE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    // Core Platform exemption: routes without @RequireModule(...) are not gated on paid modules.
    if (!requiredModule) {
      return true;
    }

    const req = context.switchToHttp().getRequest<RequestWithEntitlementSnapshot>();
    const tenantCtx = req.tenantContext;
    if (!tenantCtx || !tenantCtx.tenantId || !tenantCtx.membershipId) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }

    const moduleKey = requiredModule.trim().toLowerCase();
    const snapshot =
      req.effectiveEntitlementsSnapshot?.tenantId === tenantCtx.tenantId
        ? req.effectiveEntitlementsSnapshot
        : await this.txManager.withVerifiedMemberTransaction(tenantCtx, (tx) =>
            this.evaluator.getEffectiveEntitlements(tx, tenantCtx.tenantId),
          );

    req.effectiveEntitlementsSnapshot = snapshot;

    const entry = snapshot.modules[moduleKey];
    if (entry?.enabled === true) {
      return true;
    }

    if (snapshot.subscriptionStatus === 'SUSPENDED' || entry?.status === 'SUSPENDED') {
      throw new ForbiddenException({
        code: 'SUBSCRIPTION_SUSPENDED',
        message: `Access to module '${moduleKey}' is blocked because the workspace subscription is suspended.`,
      });
    }

    if (
      snapshot.subscriptionStatus === 'EXPIRED' ||
      snapshot.subscriptionStatus === 'CANCELLED' ||
      entry?.status === 'EXPIRED' ||
      entry?.status === 'CANCELLED'
    ) {
      throw new ForbiddenException({
        code: 'SUBSCRIPTION_EXPIRED_OR_INACTIVE',
        message: `Access to module '${moduleKey}' is blocked because the subscription is expired or inactive.`,
      });
    }

    throw new ForbiddenException({
      code: 'MODULE_NOT_ENTITLED',
      message: `Workspace is not entitled to module '${moduleKey}'.`,
    });
  }
}
