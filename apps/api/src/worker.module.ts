import { Module } from '@nestjs/common';
import { CacheModule } from './cache/cache.module';
import { AppConfigModule } from './config/app-config.module';
import { DatabaseModule } from './database/database.module';
import { QueueFoundationModule } from './jobs/queue-foundation.module';
import { PlatformEventsWorkerModule } from './platform/events/platform-events-worker.module';

@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    CacheModule,
    QueueFoundationModule,
    PlatformEventsWorkerModule,
  ],
})
export class WorkerModule {}
