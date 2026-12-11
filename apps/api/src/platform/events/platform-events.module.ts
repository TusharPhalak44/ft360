import { Module } from '@nestjs/common';
import { ConsumerRegistry } from './consumer-registry.service';
import { PlatformDomainEventPublisher } from './domain-event-publisher.service';
import { DOMAIN_EVENT_PUBLISHER } from './event-interfaces';
import { OutboxRepository } from './outbox.repository';

@Module({
  providers: [
    OutboxRepository,
    ConsumerRegistry,
    PlatformDomainEventPublisher,
    {
      provide: DOMAIN_EVENT_PUBLISHER,
      useExisting: PlatformDomainEventPublisher,
    },
  ],
  exports: [
    OutboxRepository,
    ConsumerRegistry,
    PlatformDomainEventPublisher,
    DOMAIN_EVENT_PUBLISHER,
  ],
})
export class PlatformEventsModule {}
