import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabasePoolService } from './database/database-pool.service';
import { RedisService } from './cache/redis.service';
import { WorkerModule } from './worker.module';

async function bootstrapWorker(): Promise<void> {
  const logger = new Logger('WorkerBootstrap');
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.enableShutdownHooks();

  const dbPool = app.get(DatabasePoolService);
  const redis = app.get(RedisService);

  const [dbHealth, redisHealth] = await Promise.all([
    dbPool.getHealth(),
    redis.getHealth(),
  ]);

  logger.log(
    `FT360 Background Worker ready (dbConnected=${dbHealth.connected}, role=${dbHealth.currentRole}, redisConnected=${redisHealth.connected}).`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.log(`Received ${signal}; shutting down FT360 Background Worker gracefully...`);
    try {
      await app.close();
      logger.log('FT360 Background Worker shutdown complete.');
      process.exit(0);
    } catch (error) {
      logger.error(
        `Worker graceful shutdown failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void bootstrapWorker();
