import type { Provider } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { APP_CONFIG, type AppEnvConfig } from '../../../config/env.config';
import { LocalDiskStorageDriver } from './local-disk-storage.driver';
import { S3StorageDriver } from './s3-storage.driver';
import { STORAGE_DRIVER, type StorageDriver } from './storage-driver.interface';

export const storageDriverProvider: Provider<StorageDriver> = {
  provide: STORAGE_DRIVER,
  useFactory: (config: AppEnvConfig): StorageDriver => {
    if (config.storage.driver === 's3') {
      const s3Config = config.storage.s3;
      if (!s3Config) {
        throw new Error('S3 configuration is missing while STORAGE_DRIVER="s3".');
      }

      const clientConfig: {
        region: string;
        credentials?: { accessKeyId: string; secretAccessKey: string };
      } = {
        region: s3Config.region,
      };

      if (s3Config.accessKeyId && s3Config.secretAccessKey) {
        clientConfig.credentials = {
          accessKeyId: s3Config.accessKeyId,
          secretAccessKey: s3Config.secretAccessKey,
        };
      }

      const s3Client = new S3Client(clientConfig);
      return new S3StorageDriver(s3Config.bucket, s3Client);
    }

    return new LocalDiskStorageDriver(config.storage.localRoot);
  },
  inject: [APP_CONFIG],
};
