import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../config/app-config.module';
import { DatabaseModule } from '../../database/database.module';
import { PlatformStorageModule } from '../../platform/storage';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantAuditModule } from '../tenant-audit/tenant-audit.module';
import { ImageProcessingService } from './image-processing.service';
import { OrganizationBrandingController } from './organization-branding.controller';
import { OrganizationBrandingRepository } from './organization-branding.repository';
import { OrganizationBrandingService } from './organization-branding.service';

@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    PlatformStorageModule,
    FoundationDbModule,
    AuthModule,
    TenantAuditModule,
  ],
  controllers: [OrganizationBrandingController],
  providers: [
    OrganizationBrandingRepository,
    OrganizationBrandingService,
    ImageProcessingService,
  ],
  exports: [
    OrganizationBrandingService,
    OrganizationBrandingRepository,
    ImageProcessingService,
    PlatformStorageModule,
  ],
})
export class OrganizationBrandingModule {}
