import { Injectable } from '@nestjs/common';
import type { DomainEventEnvelope } from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';
import type {
  OutboxEventRecord,
  OutboxEventStatus,
  PublishEventOptions,
} from './event-interfaces';
import { WorkerTransactionHelper } from './worker-transaction.helper';

interface OutboxRow {
  id: string;
  event_id: string;
  event_type: string;
  event_version: number;
  tenant_id: string;
  organization_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  producer_module: string;
  correlation_id: string;
  causation_id: string | null;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
  occurred_at: Date | string;
  status: OutboxEventStatus;
  attempt_count: number;
  max_attempts: number;
  available_at: Date | string;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  published_at: Date | string | null;
  dead_lettered_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIsoString(val: Date | string | null): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapOutboxRow(row: OutboxRow): OutboxEventRecord {
  return {
    id: row.id,
    eventId: row.event_id,
    eventType: row.event_type,
    eventVersion: row.event_version,
    tenantId: row.tenant_id,
    organizationId: row.organization_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    producerModule: row.producer_module,
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    payload: row.payload ?? {},
    metadata: row.metadata ?? {},
    occurredAt: toIsoString(row.occurred_at) ?? new Date().toISOString(),
    status: row.status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    availableAt: toIsoString(row.available_at) ?? new Date().toISOString(),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: toIsoString(row.lease_expires_at),
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    publishedAt: toIsoString(row.published_at),
    deadLetteredAt: toIsoString(row.dead_lettered_at),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

export function toDomainEventEnvelope(record: OutboxEventRecord): DomainEventEnvelope {
  return {
    eventId: record.eventId,
    eventType: record.eventType,
    eventVersion: record.eventVersion,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
    aggregateType: record.aggregateType,
    aggregateId: record.aggregateId,
    occurredAt: record.occurredAt,
    producerModule: record.producerModule,
    correlationId: record.correlationId,
    causationId: record.causationId,
    payload: record.payload,
    metadata: record.metadata,
  };
}

@Injectable()
export class OutboxRepository {
  constructor(private readonly workerTx: WorkerTransactionHelper) {}

  async insertInTransaction(
    tx: QueryExecutor,
    envelope: DomainEventEnvelope,
    options: PublishEventOptions = {},
  ): Promise<OutboxEventRecord> {
    const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 5, 25));
    const availableAt = options.availableAt ?? new Date();

    const result = await tx.query<OutboxRow>(
      `INSERT INTO public.platform_event_outbox (
         event_id,
         event_type,
         event_version,
         tenant_id,
         organization_id,
         aggregate_type,
         aggregate_id,
         producer_module,
         correlation_id,
         causation_id,
         payload,
         metadata,
         occurred_at,
         max_attempts,
         available_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15)
       RETURNING *`,
      [
        envelope.eventId,
        envelope.eventType,
        envelope.eventVersion,
        envelope.tenantId,
        envelope.organizationId ?? null,
        envelope.aggregateType,
        envelope.aggregateId,
        envelope.producerModule,
        envelope.correlationId,
        envelope.causationId ?? null,
        JSON.stringify(envelope.payload),
        JSON.stringify(envelope.metadata ?? {}),
        envelope.occurredAt,
        maxAttempts,
        availableAt.toISOString(),
      ],
    );

    return mapOutboxRow(result.rows[0]);
  }

  async claimBatch(
    workerId: string,
    batchSize = 25,
    leaseSeconds = 60,
  ): Promise<OutboxEventRecord[]> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<OutboxRow>(
        `SELECT * FROM public.fn_platform_claim_outbox_events($1, $2, $3)`,
        [workerId, batchSize, leaseSeconds],
      ),
    );
    return result.rows.map(mapOutboxRow);
  }

  async markPublished(outboxId: string, workerId: string): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ published: boolean }>(
        `SELECT public.fn_platform_mark_outbox_published($1, $2) AS published`,
        [outboxId, workerId],
      ),
    );
    return result.rows[0]?.published === true;
  }

  async markFailed(
    outboxId: string,
    workerId: string,
    errorCode: string,
    errorMessage: string,
    backoffSeconds: number,
  ): Promise<OutboxEventStatus> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ status: OutboxEventStatus | null }>(
        `SELECT public.fn_platform_mark_outbox_failed($1, $2, $3, $4, $5) AS status`,
        [outboxId, workerId, errorCode, errorMessage, backoffSeconds],
      ),
    );
    return result.rows[0]?.status ?? 'PENDING';
  }

  async replayEvent(outboxId: string): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ replayed: boolean }>(
        `SELECT public.fn_platform_replay_outbox_event($1) AS replayed`,
        [outboxId],
      ),
    );
    return result.rows[0]?.replayed === true;
  }

  async listByTenant(
    tx: QueryExecutor,
    tenantId: string,
    limit = 50,
  ): Promise<OutboxEventRecord[]> {
    const bounded = Math.max(1, Math.min(limit, 200));
    const result = await tx.query<OutboxRow>(
      `SELECT *
         FROM public.platform_event_outbox
        WHERE tenant_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [tenantId, bounded],
    );
    return result.rows.map(mapOutboxRow);
  }
}
