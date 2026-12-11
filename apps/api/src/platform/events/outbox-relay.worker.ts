import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { EventDispatcher } from './event-dispatcher.service';
import { PLATFORM_SCHEDULED_MAINTENANCE_QUEUE } from './event-interfaces';
import { ScheduledInvitationExpiryService } from './scheduled-invitation-expiry.service';

export const EXPIRE_STALE_INVITATIONS_JOB = 'expire-stale-invitations';

@Injectable()
export class OutboxRelayWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayWorkerService.name);
  readonly workerId = `ft360-worker-${process.pid}-${randomUUID().slice(0, 8)}`;

  private pollTimer: NodeJS.Timeout | null = null;
  private isShuttingDown = false;
  private activePollPromise: Promise<void> | null = null;

  constructor(
    private readonly dispatcher: EventDispatcher,
    @InjectQueue(PLATFORM_SCHEDULED_MAINTENANCE_QUEUE)
    private readonly maintenanceQueue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.FT360_WORKER_POLLING_DISABLED === 'true') {
      return;
    }

    await this.registerScheduledJobs();

    const intervalMs = Number.parseInt(
      process.env.FT360_OUTBOX_POLL_INTERVAL_MS ?? '2000',
      10,
    );
    const boundedInterval = Number.isFinite(intervalMs) && intervalMs >= 250 ? intervalMs : 2000;

    this.pollTimer = setInterval(() => {
      void this.runPollCycle();
    }, boundedInterval);
    this.pollTimer.unref?.();

    this.logger.log(
      `OutboxRelayWorkerService started (workerId=${this.workerId}, intervalMs=${boundedInterval}).`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activePollPromise) {
      await this.activePollPromise;
    }
    this.logger.log(`OutboxRelayWorkerService stopped cleanly (workerId=${this.workerId}).`);
  }

  async runPollCycle(): Promise<void> {
    if (this.isShuttingDown || this.activePollPromise) {
      return;
    }
    this.activePollPromise = (async () => {
      try {
        await this.dispatcher.pollAndDispatchBatch(this.workerId, 25, 60);
      } catch (error) {
        this.logger.error(
          `Outbox poll cycle failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        this.activePollPromise = null;
      }
    })();
    await this.activePollPromise;
  }

  private async registerScheduledJobs(): Promise<void> {
    try {
      await this.maintenanceQueue.upsertJobScheduler(
        EXPIRE_STALE_INVITATIONS_JOB,
        { every: 5 * 60 * 1000 },
        {
          name: EXPIRE_STALE_INVITATIONS_JOB,
          data: { batchSize: 200 },
        },
      );
    } catch (error) {
      this.logger.warn(
        `Unable to register scheduled maintenance job on startup: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

@Injectable()
@Processor(PLATFORM_SCHEDULED_MAINTENANCE_QUEUE)
export class ScheduledMaintenanceProcessor extends WorkerHost {
  constructor(
    private readonly invitationExpiryService: ScheduledInvitationExpiryService,
  ) {
    super();
  }

  async process(
    job: Job<{ batchSize?: number }, unknown, string>,
  ): Promise<unknown> {
    if (job.name === EXPIRE_STALE_INVITATIONS_JOB) {
      return this.invitationExpiryService.expireStaleInvitations(
        job.data?.batchSize ?? 200,
      );
    }
    throw new Error(`Unsupported scheduled maintenance job: ${job.name}`);
  }
}
