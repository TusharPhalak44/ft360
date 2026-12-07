import { Module } from '@nestjs/common';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantMembershipsController } from './tenant-memberships.controller';
import { TenantMembershipsService } from './tenant-memberships.service';

@Module({
  imports: [FoundationDbModule],
  controllers: [TenantMembershipsController],
  providers: [TenantMembershipsService],
  exports: [TenantMembershipsService],
})
export class TenantMembershipsModule {}
