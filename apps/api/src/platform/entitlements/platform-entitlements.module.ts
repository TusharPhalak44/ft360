import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { FeatureEntitlementGuard } from './feature-entitlement.guard';
import { ModuleEntitlementGuard } from './module-entitlement.guard';
import { SubscriptionRepository } from './subscription.repository';

@Module({
  controllers: [CatalogController],
  providers: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
  exports: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
})
export class PlatformEntitlementsModule {}
