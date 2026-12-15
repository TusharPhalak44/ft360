import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { WorkerDatabasePoolService } from '../../database/worker-database-pool.service';
import { EventDispatcher } from './event-dispatcher.service';
import {
  PLATFORM_EVENT_QUEUE,
  PLATFORM_SCHEDULED_MAINTENANCE_QUEUE,
} from './event-interfaces';
import { IdempotencyRepository } from './idempotency.repository';
import {
  OutboxRelayWorkerService,
  ScheduledMaintenanceProcessor,
} from './outbox-relay.worker';
import { PlatformEventsModule } from './platform-events.module';
import { ScheduledInvitationExpiryService } from './scheduled-invitation-expiry.service';
import { ScheduledSubscriptionLifecycleService } from './scheduled-subscription-lifecycle.service';
import { WorkerOutboxRepository } from './worker-outbox.repository';
import { WorkerTransactionHelper } from './worker-transaction.helper';

@Module({
  imports: [
    PlatformEventsModule,
    BullModule.registerQueue(
      { name: PLATFORM_EVENT_QUEUE },
      { name: PLATFORM_SCHEDULED_MAINTENANCE_QUEUE },
    ),
  ],
  providers: [
    WorkerDatabasePoolService,
    WorkerTransactionHelper,
    WorkerOutboxRepository,
    IdempotencyRepository,
    EventDispatcher,
    ScheduledInvitationExpiryService,
    ScheduledSubscriptionLifecycleService,
    OutboxRelayWorkerService,
    ScheduledMaintenanceProcessor,
  ],
  exports: [
    WorkerDatabasePoolService,
    WorkerTransactionHelper,
    WorkerOutboxRepository,
    IdempotencyRepository,
    EventDispatcher,
    ScheduledInvitationExpiryService,
    ScheduledSubscriptionLifecycleService,
    OutboxRelayWorkerService,
  ],
})
export class PlatformEventsWorkerModule {}
