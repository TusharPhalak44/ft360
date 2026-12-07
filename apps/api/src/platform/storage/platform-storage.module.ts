import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../config/app-config.module';
import { PlatformStorageService } from './platform-storage.service';
import { STORAGE_DRIVER } from './storage-driver.interface';
import { storageDriverProvider } from './storage.provider';

@Module({
  imports: [AppConfigModule],
  providers: [storageDriverProvider, PlatformStorageService],
  exports: [STORAGE_DRIVER, PlatformStorageService],
})
export class PlatformStorageModule {}
