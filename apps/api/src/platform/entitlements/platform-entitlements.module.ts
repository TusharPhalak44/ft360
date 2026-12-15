import { Module } from '@nestjs/common';
import { PlatformEventsModule } from '../events/platform-events.module';
import { CatalogController } from './catalog.controller';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { FeatureEntitlementGuard } from './feature-entitlement.guard';
import { ModuleEntitlementGuard } from './module-entitlement.guard';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service';
import { SubscriptionRepository } from './subscription.repository';

@Module({
  imports: [PlatformEventsModule],
  controllers: [CatalogController],
  providers: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    SubscriptionLifecycleService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
  exports: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    SubscriptionLifecycleService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
})
export class PlatformEntitlementsModule {}
