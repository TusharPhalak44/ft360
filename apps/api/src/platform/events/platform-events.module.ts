import { Module } from '@nestjs/common';
import { ConsumerRegistry } from './consumer-registry.service';
import { PlatformDomainEventPublisher } from './domain-event-publisher.service';
import { EventDispatcher } from './event-dispatcher.service';
import { DOMAIN_EVENT_PUBLISHER } from './event-interfaces';
import { IdempotencyRepository } from './idempotency.repository';
import { OutboxRepository } from './outbox.repository';

@Module({
  providers: [
    OutboxRepository,
    IdempotencyRepository,
    ConsumerRegistry,
    PlatformDomainEventPublisher,
    {
      provide: DOMAIN_EVENT_PUBLISHER,
      useExisting: PlatformDomainEventPublisher,
    },
    EventDispatcher,
  ],
  exports: [
    OutboxRepository,
    IdempotencyRepository,
    ConsumerRegistry,
    PlatformDomainEventPublisher,
    DOMAIN_EVENT_PUBLISHER,
    EventDispatcher,
  ],
})
export class PlatformEventsModule {}
