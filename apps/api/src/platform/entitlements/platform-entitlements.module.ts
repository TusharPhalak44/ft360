import { Module } from '@nestjs/common';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import { SubscriptionRepository } from './subscription.repository';

@Module({
  providers: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
  ],
  exports: [
    CatalogRepository,
    SubscriptionRepository,
    EntitlementEvaluationService,
  ],
})
export class PlatformEntitlementsModule {}
