import type { DomainEventEnvelope } from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';

export const PLATFORM_EVENT_QUEUE = 'platform-domain-events';
export const PLATFORM_SCHEDULED_MAINTENANCE_QUEUE = 'platform-scheduled-maintenance';

export const DOMAIN_EVENT_PUBLISHER = Symbol('DOMAIN_EVENT_PUBLISHER');

export type OutboxEventStatus = 'PENDING' | 'PROCESSING' | 'PUBLISHED' | 'DEAD_LETTERED';
export type InboxConsumptionState = 'ACQUIRED' | 'ALREADY_PROCESSED' | 'IN_PROGRESS';

export interface InboxAcquisitionResult {
  readonly state: InboxConsumptionState;
  readonly leaseToken: string | null;
}

export interface OutboxEventRecord {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly tenantId: string;
  readonly organizationId: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly producerModule: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly payload: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
  readonly occurredAt: string;
  readonly status: OutboxEventStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly publishedAt: string | null;
  readonly deadLetteredAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublishEventOptions {
  readonly maxAttempts?: number;
  readonly availableAt?: Date;
}

export interface DomainEventPublisher {
  publishInTransaction<TPayload extends Record<string, unknown>>(
    tx: QueryExecutor,
    envelope: DomainEventEnvelope<TPayload>,
    options?: PublishEventOptions,
  ): Promise<OutboxEventRecord>;
}

export interface EventConsumerContext {
  readonly workerId: string;
  readonly attemptCount: number;
  readonly correlationId: string;
}

export interface EventConsumer<
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly consumerName: string;
  readonly subscribedEventTypes: readonly string[];
  handle(
    envelope: DomainEventEnvelope<TPayload>,
    context: EventConsumerContext,
  ): Promise<void>;
}

export interface ConsumerDispatchResult {
  readonly consumerName: string;
  readonly status:
    | 'PROCESSED'
    | 'SKIPPED_ALREADY_PROCESSED'
    | 'SKIPPED_IN_PROGRESS'
    | 'STALE_LEASE_LOST'
    | 'FAILED';
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface DispatchOutcome {
  readonly outboxId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly finalOutboxStatus: OutboxEventStatus;
  readonly consumerResults: readonly ConsumerDispatchResult[];
}
