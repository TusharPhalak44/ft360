import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type DomainEventEnvelope,
  type DomainEventMetadata,
  parseEventTypeVersion,
  validateDomainEventEnvelope,
} from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';
import type {
  DomainEventPublisher,
  OutboxEventRecord,
  PublishEventOptions,
} from './event-interfaces';
import { OutboxRepository } from './outbox.repository';

export interface CreateDomainEventInput<
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly eventId?: string;
  readonly eventType: string;
  readonly eventVersion?: number;
  readonly tenantId: string;
  readonly organizationId?: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly producerModule: string;
  readonly correlationId: string;
  readonly causationId?: string | null;
  readonly occurredAt?: string;
  readonly payload: TPayload;
  readonly metadata?: DomainEventMetadata;
}

export class InvalidDomainEventContractError extends Error {
  constructor(readonly validationErrors: readonly string[]) {
    super(`Invalid domain event contract: ${validationErrors.join('; ')}`);
    this.name = 'InvalidDomainEventContractError';
  }
}

@Injectable()
export class PlatformDomainEventPublisher implements DomainEventPublisher {
  constructor(private readonly outboxRepository: OutboxRepository) {}

  buildEnvelope<TPayload extends Record<string, unknown>>(
    input: CreateDomainEventInput<TPayload>,
  ): DomainEventEnvelope<TPayload> {
    const parsedVersion = parseEventTypeVersion(input.eventType);
    const eventVersion = input.eventVersion ?? parsedVersion ?? 1;

    return {
      eventId: input.eventId ?? randomUUID(),
      eventType: input.eventType,
      eventVersion,
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      producerModule: input.producerModule,
      correlationId: input.correlationId,
      causationId: input.causationId ?? null,
      payload: input.payload,
      metadata: input.metadata ?? {},
    };
  }

  async publishInTransaction<TPayload extends Record<string, unknown>>(
    tx: QueryExecutor,
    envelope: DomainEventEnvelope<TPayload>,
    options: PublishEventOptions = {},
  ): Promise<OutboxEventRecord> {
    const validation = validateDomainEventEnvelope(envelope, {
      requireKnownContract: true,
    });
    if (!validation.valid) {
      throw new InvalidDomainEventContractError(validation.errors);
    }

    return this.outboxRepository.insertInTransaction(tx, envelope, options);
  }
}
