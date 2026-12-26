import { demoDomainSuffix, demoSessionSeconds } from '../demo/scope';
import { DelayedError, Queue, Worker, type Job } from 'bullmq';
import { Prisma, type PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import type { Logger } from 'pino';
import type { Config } from '../config';
import type { DispatchService } from './service';

export type ScheduleDispatch = (orderId: string, at: Date) => Promise<void>;
type Task = { id: string };
type TaskName = 'dispatch' | 'expire';
type Settings = Pick<Config, 'REDIS_URL' | 'DISPATCH_WORKER_CONCURRENCY' | 'DISPATCH_RECONCILIATION_INTERVAL_MS'>;
const batchSize = 100;

export function createDispatchQueue(
  database: PrismaClient, dispatch: DispatchService, config: Settings, logger: Logger, prefix = 'tomato:jobs',
) {
  const producer = new Redis(config.REDIS_URL, {
    enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 1500,
  });
  producer.on('error', () => logger.warn('Dispatch queue Redis connection failed'));
  const queue = new Queue<Task, void, TaskName>('rider-dispatch', {
    connection: producer,
    prefix,
    defaultJobOptions: {
      attempts: 4,
      backoff: { type: 'exponential', delay: 250 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  queue.on('error', () => logger.warn('Dispatch queue error'));

  let workerConnection: Redis | undefined;
  let worker: Worker<Task, void, TaskName> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let runningReconcile: Promise<void> | undefined;
  let closing = false;
  let orderCursor: { id: string; nextDispatchAt: Date | null } | undefined;
  let offerCursor: { id: string; expiresAt: Date } | undefined;

  async function enqueue(name: TaskName, id: string, at: Date | null) {
    if (producer.status !== 'ready') throw new Error('Dispatch queue Redis is unavailable');
    const suffix = name === 'dispatch' ? `-${at?.getTime() ?? 'initial'}` : '';
    await queue.add(name, { id }, {
      jobId: `${name}-${id}${suffix}`,
      delay: at ? Math.max(0, at.getTime() - Date.now()) : 0,
    });
  }

  const scheduleDispatch: ScheduleDispatch = (id, at) => enqueue('dispatch', id, at);

  async function process(job: Job<Task, void, TaskName>, token?: string) {
    const result = job.name === 'dispatch' ? await dispatch.dispatch(job.data.id) : await dispatch.expire(job.data.id);
    switch (result.kind) {
      case 'early':
        await job.moveToDelayed(Date.now() + Math.max(1, result.delayMs), token);
        throw new DelayedError();
      case 'offered':
        await enqueue('expire', result.offer.id, result.offer.expiresAt);
        break;
      case 'retry':
        await scheduleDispatch(job.data.id, result.at);
        break;
      case 'redispatch':
        await scheduleDispatch(result.orderId, result.at);
        break;
    }
  }

  async function scan() {
    // Rotate through the due rows even if earlier jobs are still waiting or retrying.
    const afterOrder = !orderCursor ? Prisma.empty : orderCursor.nextDispatchAt
      ? Prisma.sql`AND (o."nextDispatchAt", o.id) > (${orderCursor.nextDispatchAt}, ${orderCursor.id}::uuid)`
      : Prisma.sql`AND (o."nextDispatchAt" IS NOT NULL OR o.id > ${orderCursor.id}::uuid)`;
    const afterOffer = offerCursor
      ? Prisma.sql`AND ("expiresAt", id) > (${offerCursor.expiresAt}, ${offerCursor.id}::uuid)`
      : Prisma.empty;
    const [orders, offers] = await Promise.all([
      database.$queryRaw<{ id: string; nextDispatchAt: Date | null }[]>`
        SELECT o.id, o."nextDispatchAt" FROM "Order" o
        WHERE o.status = 'READY' AND o."paymentStatus" = 'PAID' AND o."assignedRiderId" IS NULL
          AND (o."nextDispatchAt" <= statement_timestamp() OR o."nextDispatchAt" IS NULL)
          ${afterOrder}
          AND NOT EXISTS (
            SELECT 1 FROM "User" u WHERE u.id = o."customerId"
              AND right(u.email, length(${demoDomainSuffix})) = ${demoDomainSuffix}
              AND u."createdAt" <= statement_timestamp() - make_interval(secs => ${demoSessionSeconds}::integer)
          )
          AND NOT EXISTS (
            SELECT 1 FROM "DispatchOffer" f WHERE f."orderId" = o.id AND f.status = 'PENDING'
          )
        ORDER BY o."nextDispatchAt" ASC NULLS FIRST, o.id LIMIT ${batchSize}
      `,
      database.$queryRaw<{ id: string; expiresAt: Date }[]>`
        SELECT id, "expiresAt" FROM "DispatchOffer" WHERE status = 'PENDING' AND "expiresAt" <= statement_timestamp()
        ${afterOffer}
        ORDER BY "expiresAt", id LIMIT ${batchSize}
      `,
    ]);
    for (const offer of offers) {
      await enqueue('expire', offer.id, null);
      offerCursor = offer;
    }
    if (offers.length < batchSize) offerCursor = undefined;
    for (const order of orders) {
      await enqueue('dispatch', order.id, order.nextDispatchAt);
      orderCursor = order;
    }
    if (orders.length < batchSize) orderCursor = undefined;
  }

  function reconcile(): Promise<void> {
    if (closing) return Promise.resolve();
    if (!runningReconcile) {
      runningReconcile = scan().catch(() => logger.warn('Dispatch reconciliation failed'))
        .finally(() => { runningReconcile = undefined; });
    }
    return runningReconcile;
  }

  function startupReconcile() {
    void reconcile();
  }

  return {
    scheduleDispatch,
    reconcile,
    waitUntilReady: () => queue.waitUntilReady(),
    start() {
      if (worker || closing) return;
      workerConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 2000 });
      workerConnection.on('error', () => logger.warn('Dispatch worker Redis connection failed'));
      worker = new Worker<Task, void, TaskName>(queue.name, process, {
        connection: workerConnection,
        prefix,
        concurrency: config.DISPATCH_WORKER_CONCURRENCY,
        autorun: false,
      });
      worker.on('error', () => logger.warn('Dispatch worker error'));
      worker.on('failed', (job, error) => {
        logger.warn({ jobId: job?.id, errorName: error.name }, 'Dispatch job failed');
      });
      void worker.run().catch(() => logger.error('Dispatch worker stopped unexpectedly'));
      if (producer.status === 'ready') startupReconcile();
      else producer.once('ready', startupReconcile);
      timer = setInterval(startupReconcile, config.DISPATCH_RECONCILIATION_INTERVAL_MS);
      timer.unref();
    },
    async close() {
      closing = true;
      clearInterval(timer);
      producer.off('ready', startupReconcile);
      try {
        await Promise.all([worker?.close(), runningReconcile]);
      } finally {
        workerConnection?.disconnect();
        try {
          await queue.close();
        } finally {
          producer.disconnect();
        }
      }
    },
  };
}
