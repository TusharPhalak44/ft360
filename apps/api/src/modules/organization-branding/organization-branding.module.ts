import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../config/app-config.module';
import { DatabaseModule } from '../../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { FoundationDbModule } from '../foundation-db/foundation-db.module';
import { TenantAuditModule } from '../tenant-audit/tenant-audit.module';
import { ImageProcessingService } from './image-processing.service';
import { OrganizationBrandingController } from './organization-branding.controller';
import { OrganizationBrandingRepository } from './organization-branding.repository';
import { OrganizationBrandingService } from './organization-branding.service';
import { storageDriverProvider } from './storage/storage.provider';
import { STORAGE_DRIVER } from './storage/storage-driver.interface';

@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    FoundationDbModule,
    AuthModule,
    TenantAuditModule,
  ],
  controllers: [OrganizationBrandingController],
  providers: [
    OrganizationBrandingRepository,
    OrganizationBrandingService,
    ImageProcessingService,
    storageDriverProvider,
  ],
  exports: [
    OrganizationBrandingService,
    OrganizationBrandingRepository,
    ImageProcessingService,
    STORAGE_DRIVER,
  ],
})
export class OrganizationBrandingModule {}
