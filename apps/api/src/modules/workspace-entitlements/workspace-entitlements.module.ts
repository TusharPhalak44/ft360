import { Module } from '@nestjs/common';
import { PlatformEntitlementsModule } from '../../platform/entitlements/platform-entitlements.module';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantAuditModule } from '../tenant-audit/tenant-audit.module';
import { WorkspaceEntitlementControlsController } from './workspace-entitlement-controls.controller';
import { WorkspaceEntitlementsController } from './workspace-entitlements.controller';
import { WorkspaceSubscriptionsController } from './workspace-subscriptions.controller';

@Module({
  imports: [AuthModule, FoundationDbModule, TenantAuditModule, PlatformEntitlementsModule],
  controllers: [
    WorkspaceEntitlementsController,
    WorkspaceSubscriptionsController,
    WorkspaceEntitlementControlsController,
  ],
})
export class WorkspaceEntitlementsModule {}
