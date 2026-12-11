import { Injectable } from '@nestjs/common';
import { DatabasePoolService } from '../../database/database-pool.service';
import type { InboxConsumptionState } from './event-interfaces';

@Injectable()
export class IdempotencyRepository {
  constructor(private readonly dbPool: DatabasePoolService) {}

  async beginConsumption(
    tenantId: string,
    eventId: string,
    eventType: string,
    consumerName: string,
    correlationId: string,
  ): Promise<InboxConsumptionState> {
    const result = await this.dbPool.queryUnscoped<{ state: InboxConsumptionState }>(
      `SELECT public.fn_platform_begin_event_consumption($1, $2, $3, $4, $5) AS state`,
      [tenantId, eventId, eventType, consumerName, correlationId],
    );
    return result.rows[0]?.state ?? 'ACQUIRED';
  }

  async completeConsumption(eventId: string, consumerName: string): Promise<boolean> {
    const result = await this.dbPool.queryUnscoped<{ completed: boolean }>(
      `SELECT public.fn_platform_complete_event_consumption($1, $2) AS completed`,
      [eventId, consumerName],
    );
    return result.rows[0]?.completed === true;
  }

  async failConsumption(
    eventId: string,
    consumerName: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<boolean> {
    const result = await this.dbPool.queryUnscoped<{ failed: boolean }>(
      `SELECT public.fn_platform_fail_event_consumption($1, $2, $3, $4) AS failed`,
      [eventId, consumerName, errorCode, errorMessage],
    );
    return result.rows[0]?.failed === true;
  }
}

export { IdempotencyRepository as EventDeliveryRepository };
