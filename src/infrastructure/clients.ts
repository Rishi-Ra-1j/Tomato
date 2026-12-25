import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import type { Logger } from 'pino';
import type { Config } from '../config';

export function createClients(config: Config, logger: Logger) {
  const postgres = new PrismaClient({ datasourceUrl: config.DATABASE_URL });
  const redis = new Redis(config.REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    connectTimeout: 2000,
    commandTimeout: 1500,
    maxRetriesPerRequest: 1,
  });
  redis.on('error', () => logger.warn('Redis connection error'));

  return {
    postgres,
    redis,
    start() {
      void redis.connect().catch(() => logger.warn('Redis initial connection failed'));
    },
    checks: {
      postgres: () => postgres.$queryRaw`SELECT 1`,
      redis: () => redis.ping(),
    },
    async close() {
      redis.disconnect();
      await postgres.$disconnect();
    },
  };
}
