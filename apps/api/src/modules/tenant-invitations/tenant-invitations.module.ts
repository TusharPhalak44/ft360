import { Module } from '@nestjs/common';
import { PlatformEntitlementsModule } from '../../platform/entitlements/platform-entitlements.module';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { PublicInvitationsController } from './public-invitations.controller';
import { TenantInvitationsRepository } from './tenant-invitations.repository';
import { TenantInvitationsService } from './tenant-invitations.service';
import { WorkspaceInvitationsController } from './workspace-invitations.controller';

@Module({
  imports: [AuthModule, FoundationDbModule, PlatformEntitlementsModule],
  controllers: [WorkspaceInvitationsController, PublicInvitationsController],
  providers: [TenantInvitationsRepository, TenantInvitationsService],
  exports: [TenantInvitationsService],
})
export class TenantInvitationsModule {}
