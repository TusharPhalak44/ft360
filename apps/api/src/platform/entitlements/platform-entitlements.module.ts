import { Module } from '@nestjs/common';
import { PlatformEventsModule } from '../events/platform-events.module';
import { CatalogController } from './catalog.controller';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { EntitlementOverrideService } from './entitlement-override.service';
import { FeatureEntitlementGuard } from './feature-entitlement.guard';
import { ModuleEntitlementGuard } from './module-entitlement.guard';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service';
import { SubscriptionRepository } from './subscription.repository';
import { UsageMeteringService } from './usage-metering.service';

@Module({
  imports: [PlatformEventsModule],
  controllers: [CatalogController],
  providers: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    EntitlementOverrideService,
    UsageMeteringService,
    SubscriptionLifecycleService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
  exports: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
    EntitlementOverrideService,
    UsageMeteringService,
    SubscriptionLifecycleService,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
  ],
})
export class PlatformEntitlementsModule {}
