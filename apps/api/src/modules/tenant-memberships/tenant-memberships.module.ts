import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantAuditModule } from '../tenant-audit/tenant-audit.module';
import { TenantMembershipsController } from './tenant-memberships.controller';
import { TenantMembershipsService } from './tenant-memberships.service';
import { WorkspaceOwnershipController } from './workspace-ownership.controller';

@Module({
  imports: [AuthModule, FoundationDbModule, TenantAuditModule],
  controllers: [TenantMembershipsController, WorkspaceOwnershipController],
  providers: [TenantMembershipsService],
  exports: [TenantMembershipsService],
})
export class TenantMembershipsModule {}
