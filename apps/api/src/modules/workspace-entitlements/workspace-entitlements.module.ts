import { Module } from '@nestjs/common';
import { PlatformEntitlementsModule } from '../../platform/entitlements/platform-entitlements.module';
import { AuthModule } from '../auth/auth.module';
import { WorkspaceEntitlementsController } from './workspace-entitlements.controller';

@Module({
  imports: [AuthModule, PlatformEntitlementsModule],
  controllers: [WorkspaceEntitlementsController],
})
export class WorkspaceEntitlementsModule {}
