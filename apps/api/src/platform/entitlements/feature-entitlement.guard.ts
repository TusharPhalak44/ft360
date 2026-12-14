import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { REQUIRED_FEATURE_KEY } from './entitlement.decorators';
import type { RequestWithEntitlementSnapshot } from './module-entitlement.guard';

/**
 * Enforces `@RequireFeature(...)` checks against both:
 *   1. The feature's active catalog registration (`feature_catalog` + active parent module),
 *   2. The parent module's entitlement in `EffectiveEntitlementsSnapshot`, and
 *   3. The feature's own `enabled === true` entitlement.
 *
 * A feature entitlement can never bypass parent module restrictions, RBAC,
 * or PostgreSQL FORCE RLS.
 */
@Injectable()
export class FeatureEntitlementGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly txManager: TenantTransactionManager,
    private readonly catalogRepo: CatalogRepository,
    private readonly evaluator: EntitlementEvaluationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredFeature = this.reflector.getAllAndOverride<string>(REQUIRED_FEATURE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredFeature) {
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

    const featureKey = requiredFeature.trim().toLowerCase();

    const { featureEntry, snapshot } = await this.txManager.withVerifiedMemberTransaction(
      tenantCtx,
      async (tx) => {
        const [catalogFeature, snap] = await Promise.all([
          this.catalogRepo.getActiveFeatureWithModuleKey(featureKey, tx),
          req.effectiveEntitlementsSnapshot?.tenantId === tenantCtx.tenantId
            ? Promise.resolve(req.effectiveEntitlementsSnapshot)
            : this.evaluator.getEffectiveEntitlements(tx, tenantCtx.tenantId),
        ]);
        return { featureEntry: catalogFeature, snapshot: snap };
      },
    );

    req.effectiveEntitlementsSnapshot = snapshot;

    if (!featureEntry) {
      throw new ForbiddenException({
        code: 'FEATURE_NOT_FOUND_OR_INACTIVE',
        message: `Feature '${featureKey}' is not registered or active in the platform catalog.`,
      });
    }

    const parentModule = snapshot.modules[featureEntry.moduleKey];
    if (parentModule?.enabled !== true) {
      throw new ForbiddenException({
        code: 'PARENT_MODULE_NOT_ENTITLED',
        message: `Feature '${featureKey}' is unavailable because parent module '${featureEntry.moduleKey}' is not entitled.`,
      });
    }

    if (snapshot.features[featureKey]?.enabled !== true) {
      throw new ForbiddenException({
        code: 'FEATURE_NOT_ENTITLED',
        message: `Workspace is not entitled to feature '${featureKey}'.`,
      });
    }

    return true;
  }
}
