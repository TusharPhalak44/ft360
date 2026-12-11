import { Injectable, Logger } from '@nestjs/common';
import { validateDomainEventEnvelope } from '@ft360/shared-types';
import { ConsumerRegistry } from './consumer-registry.service';
import type {
  ConsumerDispatchResult,
  DispatchOutcome,
  OutboxEventRecord,
} from './event-interfaces';
import { IdempotencyRepository } from './idempotency.repository';
import { toDomainEventEnvelope } from './outbox.repository';
import { WorkerOutboxRepository } from './worker-outbox.repository';

export function computeExponentialBackoffSeconds(
  attemptCount: number,
  baseSeconds = 15,
  maxSeconds = 3600,
): number {
  const exponent = Math.max(0, attemptCount - 1);
  return Math.min(baseSeconds * Math.pow(2, exponent), maxSeconds);
}

@Injectable()
export class EventDispatcher {
  private readonly logger = new Logger(EventDispatcher.name);

  constructor(
    private readonly outboxRepository: WorkerOutboxRepository,
    private readonly idempotencyRepository: IdempotencyRepository,
    private readonly consumerRegistry: ConsumerRegistry,
  ) {}

  async pollAndDispatchBatch(
    workerId: string,
    batchSize = 25,
    leaseSeconds = 60,
  ): Promise<DispatchOutcome[]> {
    const claimed = await this.outboxRepository.claimBatch(
      workerId,
      batchSize,
      leaseSeconds,
    );
    const outcomes: DispatchOutcome[] = [];
    for (const record of claimed) {
      const outcome = await this.dispatchOutboxRecord(record, workerId, leaseSeconds);
      outcomes.push(outcome);
    }
    return outcomes;
  }

  async dispatchOutboxRecord(
    record: OutboxEventRecord,
    workerId: string,
    leaseSeconds = 60,
  ): Promise<DispatchOutcome> {
    const envelope = toDomainEventEnvelope(record);
    const validation = validateDomainEventEnvelope(envelope, {
      requireKnownContract: true,
    });

    if (!validation.valid) {
      const msg = validation.errors.join('; ').slice(0, 500);
      const backoff = computeExponentialBackoffSeconds(record.attemptCount);
      const finalStatus = await this.outboxRepository.markFailed(
        record.id,
        workerId,
        'INVALID_EVENT_CONTRACT',
        msg,
        backoff,
      );
      return {
        outboxId: record.id,
        eventId: record.eventId,
        eventType: record.eventType,
        finalOutboxStatus: finalStatus,
        consumerResults: [],
      };
    }

    const consumers = this.consumerRegistry.getConsumersForEvent(record.eventType);
    if (consumers.length === 0) {
      await this.outboxRepository.markPublished(record.id, workerId);
      return {
        outboxId: record.id,
        eventId: record.eventId,
        eventType: record.eventType,
        finalOutboxStatus: 'PUBLISHED',
        consumerResults: [],
      };
    }

    const consumerResults: ConsumerDispatchResult[] = [];
    let firstFailure: { errorCode: string; errorMessage: string } | null = null;

    for (const consumer of consumers) {
      let acquiredLeaseToken: string | null = null;
      try {
        const acquisition = await this.idempotencyRepository.beginConsumption(
          record.tenantId,
          record.eventId,
          record.eventType,
          consumer.consumerName,
          record.correlationId,
          workerId,
          leaseSeconds,
        );

        if (acquisition.state === 'ALREADY_PROCESSED') {
          consumerResults.push({
            consumerName: consumer.consumerName,
            status: 'SKIPPED_ALREADY_PROCESSED',
          });
          continue;
        }

        if (acquisition.state === 'IN_PROGRESS' || !acquisition.leaseToken) {
          if (!firstFailure) {
            firstFailure = {
              errorCode: 'CONSUMER_IN_PROGRESS',
              errorMessage: `Consumer "${consumer.consumerName}" has an active lease held by another worker.`,
            };
          }
          consumerResults.push({
            consumerName: consumer.consumerName,
            status: 'SKIPPED_IN_PROGRESS',
          });
          continue;
        }

        acquiredLeaseToken = acquisition.leaseToken;

        await consumer.handle(envelope, {
          workerId,
          attemptCount: record.attemptCount,
          correlationId: record.correlationId,
        });

        const completed = await this.idempotencyRepository.completeConsumption(
          record.eventId,
          consumer.consumerName,
          workerId,
          acquiredLeaseToken,
        );

        if (!completed) {
          this.logger.warn(
            `Stale worker "${workerId}" lost inbox lease before completing "${consumer.consumerName}" for event ${record.eventId}.`,
          );
          if (!firstFailure) {
            firstFailure = {
              errorCode: 'STALE_LEASE_LOST',
              errorMessage: `Worker "${workerId}" lost inbox lease before completing "${consumer.consumerName}".`,
            };
          }
          consumerResults.push({
            consumerName: consumer.consumerName,
            status: 'STALE_LEASE_LOST',
          });
          continue;
        }

        consumerResults.push({
          consumerName: consumer.consumerName,
          status: 'PROCESSED',
        });
      } catch (error) {
        const errorCode =
          error instanceof Error && error.name ? error.name.slice(0, 64) : 'CONSUMER_ERROR';
        const errorMessage =
          error instanceof Error ? error.message.slice(0, 500) : 'Unknown consumer error';

        this.logger.warn(
          `Consumer "${consumer.consumerName}" failed for event ${record.eventId} (${record.eventType}): ${errorMessage}`,
        );

        if (acquiredLeaseToken) {
          try {
            await this.idempotencyRepository.failConsumption(
              record.eventId,
              consumer.consumerName,
              workerId,
              acquiredLeaseToken,
              errorCode,
              errorMessage,
            );
          } catch (inboxError) {
            this.logger.error(
              `Failed to record inbox failure for consumer "${consumer.consumerName}": ${
                inboxError instanceof Error ? inboxError.message : String(inboxError)
              }`,
            );
          }
        }

        if (!firstFailure) {
          firstFailure = { errorCode, errorMessage };
        }

        consumerResults.push({
          consumerName: consumer.consumerName,
          status: 'FAILED',
          errorCode,
          errorMessage,
        });
      }
    }

    if (firstFailure) {
      const backoff = computeExponentialBackoffSeconds(record.attemptCount);
      const finalStatus = await this.outboxRepository.markFailed(
        record.id,
        workerId,
        firstFailure.errorCode,
        firstFailure.errorMessage,
        backoff,
      );
      return {
        outboxId: record.id,
        eventId: record.eventId,
        eventType: record.eventType,
        finalOutboxStatus: finalStatus,
        consumerResults,
      };
    }

    await this.outboxRepository.markPublished(record.id, workerId);
    return {
      outboxId: record.id,
      eventId: record.eventId,
      eventType: record.eventType,
      finalOutboxStatus: 'PUBLISHED',
      consumerResults,
    };
  }
}
