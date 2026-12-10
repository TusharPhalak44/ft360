import { Module } from '@nestjs/common';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantAuditModule } from '../tenant-audit/tenant-audit.module';
import { TenantMembershipsController } from './tenant-memberships.controller';
import { TenantMembershipsService } from './tenant-memberships.service';

@Module({
  imports: [FoundationDbModule, TenantAuditModule],
  controllers: [TenantMembershipsController],
  providers: [TenantMembershipsService],
  exports: [TenantMembershipsService],
})
export class TenantMembershipsModule {}
