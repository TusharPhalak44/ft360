import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import {
  PLATFORM_EVENT_QUEUE,
  PLATFORM_SCHEDULED_MAINTENANCE_QUEUE,
} from './event-interfaces';
import {
  OutboxRelayWorkerService,
  ScheduledMaintenanceProcessor,
} from './outbox-relay.worker';
import { PlatformEventsModule } from './platform-events.module';
import { ScheduledInvitationExpiryService } from './scheduled-invitation-expiry.service';

@Module({
  imports: [
    PlatformEventsModule,
    BullModule.registerQueue(
      { name: PLATFORM_EVENT_QUEUE },
      { name: PLATFORM_SCHEDULED_MAINTENANCE_QUEUE },
    ),
  ],
  providers: [
    ScheduledInvitationExpiryService,
    OutboxRelayWorkerService,
    ScheduledMaintenanceProcessor,
  ],
  exports: [
    ScheduledInvitationExpiryService,
    OutboxRelayWorkerService,
  ],
})
export class PlatformEventsWorkerModule {}
