import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaClient, Role } from '@prisma/client';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { createTokens } from '../src/auth/tokens';
import { loadConfig } from '../src/config';
import { createDispatchQueue, type ScheduleDispatch } from '../src/dispatch/queue';
import { createDispatchService } from '../src/dispatch/service';
import { apiRoutes } from '../src/http/api';
import { createLocationStorage } from '../src/locations/storage';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('M4 dispatch with PostgreSQL, Redis and BullMQ', () => {
  const prefix = `tomato:test:${randomUUID()}`;
  const queuePrefix = `${prefix}:jobs`;
  const geo = `${prefix}:riders:geo`;
  const seen = `${prefix}:riders:last-seen`;
  const center = { lat: 25.5941, lng: 85.1376 };
  const customerId = randomUUID();
  const restaurantId = randomUUID();
  const [near, next, third, outside] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  const riders = [near, next, third, outside];
  const logger = pino({ level: 'silent' });
  const secret = randomBytes(32).toString('hex');
  const tokens = createTokens(secret, 86400);
  const config = loadConfig({
    DATABASE_URL: databaseUrl ?? 'postgresql://localhost/postgres', JWT_SECRET: secret,
    REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    DISPATCH_OFFER_DURATION_MS: '15000',
    DISPATCH_RETRY_DELAY_MS: '500',
    DISPATCH_RECONCILIATION_INTERVAL_MS: '60000',
  });

  let database: PrismaClient;
  let redis: Redis;
  let locations: ReturnType<typeof createLocationStorage>;
  let dispatch: ReturnType<typeof createDispatchService>;
  let runtime: ReturnType<typeof createDispatchQueue> | undefined;
  let observer: Queue | undefined;
  let app: ReturnType<typeof createApp>;

  function buildApp(schedule?: ScheduleDispatch, locationRedis = redis) {
    return createApp({
      logger, checks: { postgres: () => database.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      api: apiRoutes(config, database, locationRedis, logger, prefix, schedule),
    });
  }

  beforeAll(async () => {
    if (!new URL(databaseUrl!).searchParams.get('schema')?.startsWith('tomato_test_')) {
      throw new Error('Use a tomato_test_ PostgreSQL schema');
    }
    database = new PrismaClient({ datasourceUrl: databaseUrl });
    redis = new Redis(config.REDIS_URL, {
      lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 1500,
      retryStrategy: () => null,
    });
    redis.on('error', () => {});
    await redis.connect();
    locations = createLocationStorage(redis, prefix);
    dispatch = createDispatchService(database, locations, config);
    await database.$transaction([
      database.user.createMany({
        data: [
          { id: customerId, role: Role.CUSTOMER }, { id: restaurantId, role: Role.RESTAURANT },
          ...riders.map(id => ({ id, role: Role.RIDER })),
        ].map(actor => ({ ...actor, email: `${actor.id}@dispatch.test.invalid` })),
      }),
      database.restaurantProfile.create({ data: { userId: restaurantId, ...center } }),
      database.riderProfile.createMany({ data: riders.map(userId => ({ userId, capacity: 1 })) }),
    ]);
    app = buildApp();
  });

  async function cleanQueueKeys() {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${queuePrefix}:*`, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await runtime?.close();
    await observer?.close();
    runtime = undefined;
    observer = undefined;
    if (!database || redis?.status !== 'ready') return;
    await cleanQueueKeys();
    await redis.del(geo, seen);
    await database.$transaction([
      database.dispatchOffer.deleteMany({ where: { order: { customerId } } }),
      database.order.deleteMany({ where: { customerId } }),
      database.riderProfile.updateMany({
        where: { userId: { in: riders } }, data: { capacity: 1, assignedCount: 0, reservedCount: 0 },
      }),
    ]);
    app = buildApp();
  });

  afterAll(async () => {
    try {
      if (database) {
        await database.$transaction([
          database.riderProfile.deleteMany({ where: { userId: { in: riders } } }),
          database.restaurantProfile.deleteMany({ where: { userId: restaurantId } }),
          database.user.deleteMany({ where: { id: { in: [customerId, restaurantId, ...riders] } } }),
        ]);
      }
    } finally {
      redis?.disconnect();
      await database?.$disconnect();
    }
  });

  async function waitFor<T>(query: () => Promise<T>, isReady: (result: T) => boolean, timeoutMs = 6000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    do {
      const result = await query();
      if (isReady(result)) return result;
      await sleep(25);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for dispatch fixture');
  }

  async function order(status: 'READY' | 'ACCEPTED' = 'READY') {
    return database.order.create({
      data: {
        customerId, restaurantId, total: 50, paymentStatus: 'PAID', status,
        items: [{ name: 'Pizza', quantity: 1, price: 50 }],
        deliveryLat: center.lat, deliveryLng: center.lng,
        readyAt: status === 'READY' ? new Date() : null,
        nextDispatchAt: status === 'READY' ? new Date() : null,
        idempotencyKey: randomUUID(), requestFingerprint: 'dispatch-fixture',
      },
    });
  }

  async function online(...ids: string[]) {
    await locations.write(ids.map((id, index) => ({
      id, lat: center.lat + index * 0.002, lng: center.lng,
    })));
  }

  async function reserve(orderId: string) {
    const result = await dispatch.dispatch(orderId);
    if (result.kind !== 'offered') throw new Error(`Expected offer, got ${result.kind}`);
    return result.offer;
  }

  function auth(id: string, role: Role = Role.RIDER) {
    return `Bearer ${tokens.issue({ id, role })}`;
  }

  function accept(riderId: string, offerId: string, actorId = riderId) {
    return request(app).post(`/api/riders/${riderId}/offers/${offerId}/accept`)
      .set('Authorization', auth(actorId));
  }

  function transition(orderId: string, status: string, actorId: string, role: Role = Role.RIDER) {
    return request(app).post(`/api/orders/${orderId}/status`).set('Authorization', auth(actorId, role)).send({ status });
  }

  async function due(offerId: string) {
    await database.dispatchOffer.update({ where: { id: offerId }, data: { expiresAt: new Date(0) } });
  }

  async function invariants() {
    const duplicates = await database.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM (
        SELECT f."orderId", f.status FROM "DispatchOffer" f JOIN "Order" o ON o.id = f."orderId"
        WHERE o."customerId" = ${customerId}::uuid AND f.status IN ('PENDING', 'ACCEPTED')
        GROUP BY f."orderId", f.status HAVING count(*) > 1
      ) duplicate
    `;
    expect(duplicates[0]?.count).toBe(0);
    const profiles = await database.$queryRaw<{
      capacity: number; assignedCount: number; reservedCount: number; pending: number; active: number;
    }[]>`
      SELECT r.capacity, r."assignedCount", r."reservedCount",
        (SELECT count(*)::int FROM "DispatchOffer" f WHERE f."riderId" = r."userId" AND f.status = 'PENDING') AS pending,
        (SELECT count(*)::int FROM "Order" o WHERE o."assignedRiderId" = r."userId"
          AND o.status IN ('READY', 'PICKED_UP')) AS active
      FROM "RiderProfile" r WHERE r."userId" IN (${near}::uuid, ${next}::uuid, ${third}::uuid, ${outside}::uuid)
    `;
    for (const profile of profiles) {
      expect(profile.assignedCount).toBeGreaterThanOrEqual(0);
      expect(profile.reservedCount).toBeGreaterThanOrEqual(0);
      expect(profile.assignedCount + profile.reservedCount).toBeLessThanOrEqual(profile.capacity);
      expect(profile.reservedCount).toBe(profile.pending);
      expect(profile.assignedCount).toBe(profile.active);
    }
  }

  async function startQueue(offerDurationMs = config.DISPATCH_OFFER_DURATION_MS) {
    const workerService = createDispatchService(database, locations, {
      ...config, DISPATCH_OFFER_DURATION_MS: offerDurationMs,
    });
    runtime = createDispatchQueue(database, workerService, config, logger, queuePrefix);
    observer = new Queue('rider-dispatch', { connection: redis, prefix: queuePrefix });
    await observer.waitUntilReady();
    runtime.start();
    await runtime.waitUntilReady();
    app = buildApp(runtime.scheduleDispatch);
  }

  test('selects the nearest eligible rider and skips offline, full and outside riders', async () => {
    await online(near, next, third);
    await redis.zadd(seen, Date.now() - 61000, near);
    await locations.write([{ id: outside, lat: center.lat + 0.2, lng: center.lng }]);
    const first = await order();
    expect((await reserve(first.id)).riderId).toBe(next);
    const second = await order();
    expect((await reserve(second.id)).riderId).toBe(third);
    const thirdOrder = await order();
    expect((await dispatch.dispatch(thirdOrder.id)).kind).toBe('retry');
    expect(await database.order.findUnique({ where: { id: thirdOrder.id } })).toMatchObject({
      status: 'READY', assignedRiderId: null, dispatchCycle: 1, nextDispatchAt: expect.any(Date),
    });
    expect((await dispatch.dispatch(thirdOrder.id)).kind).toBe('early');
    await invariants();
  });

  test('lists only owned pending and unexpired offers', async () => {
    await online(near, next, third);
    const accepted = await reserve((await order()).id);
    await accept(near, accepted.id).expect(200);
    const expired = await reserve((await order()).id);
    await due(expired.id);
    const pending = await reserve((await order()).id);
    for (const [riderId, expected] of [
      [near, []], [next, []], [third, [{ offer_id: pending.id, order_id: pending.orderId }]],
    ] as const) {
      await request(app).get(`/api/riders/${riderId}/offers`).set('Authorization', auth(riderId))
        .expect(200, { offers: expected });
    }
    await request(app).get(`/api/riders/${third}/offers`).set('Authorization', auth(near)).expect(403);
    await request(app).get(`/api/riders/${third}/offers`).set('Authorization', auth(customerId, Role.CUSTOMER)).expect(403);
    await request(app).get(`/api/riders/${third}/offers`).expect(401);
    await invariants();
  });

  test('rejects unauthorized, missing, invalid and expired offers without releasing a reservation', async () => {
    await online(near);
    const offer = await reserve((await order()).id);
    await accept(next, offer.id).expect(403);
    await accept(near, offer.id, next).expect(403);
    await accept(near, randomUUID()).expect(404);
    await accept(near, 'invalid').expect(400);
    await due(offer.id);
    await accept(near, offer.id).expect(409);
    expect(await database.dispatchOffer.findUnique({ where: { id: offer.id } })).toMatchObject({ status: 'PENDING' });
    await invariants();
  });

  test('handles offline freshness and a real Redis read error without assigning', async () => {
    await online(near);
    const offer = await reserve((await order()).id);
    await redis.zadd(seen, Date.now() - 61000, near);
    await accept(near, offer.id).expect(409);
    await redis.del(geo);
    await redis.set(geo, 'invalid redis location type');
    await accept(near, offer.id).expect(503);
    expect(await database.order.findUnique({ where: { id: offer.orderId } })).toMatchObject({ assignedRiderId: null });
    await invariants();
  });

  test('concurrent duplicate dispatch reserves at most one offer for an order', async () => {
    await online(near, next);
    const ready = await order();
    const results = await Promise.all(Array.from({ length: 8 }, () => dispatch.dispatch(ready.id)));
    expect(results.filter(result => result.kind === 'offered')).toHaveLength(1);
    await invariants();
  });

  test.each([1, 2])('parallel orders respect a rider capacity of %i including mixed assignments', async capacity => {
    await online(near);
    await database.riderProfile.update({ where: { userId: near }, data: { capacity } });
    const results = await Promise.all((await Promise.all([order(), order(), order()])).map(ready => dispatch.dispatch(ready.id)));
    const offered = results.filter(result => result.kind === 'offered');
    expect(offered).toHaveLength(capacity);
    await accept(near, offered[0]!.offer.id).expect(200);
    expect(await database.riderProfile.findUnique({ where: { userId: near } })).toMatchObject({
      assignedCount: 1, reservedCount: capacity - 1,
    });
    await invariants();
  });

  test('concurrent acceptance is idempotent, even after delivery and subsequent loss of freshness', async () => {
    await online(near);
    const offer = await reserve((await order()).id);
    const results = await Promise.all(Array.from({ length: 5 }, () => accept(near, offer.id)));
    for (const response of results) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        offer_id: offer.id, order_id: offer.orderId, rider_id: near, status: 'ACCEPTED',
      });
    }
    expect(await database.order.findUnique({ where: { id: offer.orderId } })).toMatchObject({
      status: 'READY', assignedRiderId: near, nextDispatchAt: null,
    });
    await transition(offer.orderId, 'PICKED_UP', near).expect(200);
    await transition(offer.orderId, 'DELIVERED', near).expect(200);
    const disconnected = redis.duplicate({ lazyConnect: true, enableOfflineQueue: false });
    disconnected.disconnect();
    const activeApp = app;
    try {
      app = buildApp(undefined, disconnected);
      await accept(near, offer.id).expect(200);
    } finally {
      app = activeApp;
    }
    expect((await dispatch.expire(offer.id)).kind).toBe('idle');
    await online(near);
    expect((await reserve((await order()).id)).riderId).toBe(near);
    await invariants();
  });

  test('serializes acceptance and duplicate expiration around the deadline', async () => {
    await online(near);
    const first = await reserve((await order()).id);
    const [winner, early] = await Promise.all([accept(near, first.id), dispatch.expire(first.id)]);
    expect(winner.status).toBe(200);
    expect(['early', 'idle']).toContain(early.kind);
    expect((await dispatch.expire(first.id)).kind).toBe('idle');
    await online(next);
    const expired = await reserve((await order()).id);
    await due(expired.id);
    const [rejected, ...results] = await Promise.all([
      accept(next, expired.id), dispatch.expire(expired.id), dispatch.expire(expired.id), dispatch.expire(expired.id),
    ]);
    expect(rejected.status).toBe(409);
    expect(results.filter(result => result.kind === 'redispatch')).toHaveLength(1);
    expect(await database.dispatchOffer.findUnique({ where: { id: expired.id } })).toMatchObject({ status: 'EXPIRED' });
    await invariants();
  });

  test('samples the deadline after lock acquisition and rechecks accepted offers across freshness failure', async () => {
    await online(near);
    const offer = await reserve((await order()).id);
    let reportFreshness!: () => void;
    let continueAcceptance!: () => void;
    const readiness = new Promise<void>(resolve => { reportFreshness = resolve; });
    const resume = new Promise<void>(resolve => { continueAcceptance = resolve; });
    const delayedCheck = createDispatchService(database, {
      ...locations,
      async isOnline(id) {
        const wasOnline = await locations.isOnline(id);
        reportFreshness();
        await resume;
        return wasOnline;
      },
    }, config);
    const attemptedAcceptance = delayedCheck.accept(offer.id, near).catch((error: unknown) => error);
    await readiness;
    await database.$transaction(async transaction => {
      await transaction.$queryRaw`SELECT id FROM "Order" WHERE id = ${offer.orderId}::uuid FOR UPDATE`;
      continueAcceptance();
      await waitFor(() => database.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%SELECT id FROM "Order"%'
        ) AS blocked
      `, rows => rows[0]?.blocked === true);
      await transaction.dispatchOffer.update({ where: { id: offer.id }, data: { expiresAt: new Date(0) } });
    }, { timeout: 10000 });
    await expect(attemptedAcceptance).resolves.toMatchObject({ status: 409 });
    await dispatch.expire(offer.id);

    const other = await reserve((await order()).id);
    let reportFailure!: () => void;
    let finishFailure!: () => void;
    const attempted = new Promise<void>(resolve => { reportFailure = resolve; });
    const complete = new Promise<void>(resolve => { finishFailure = resolve; });
    const failingCheck = createDispatchService(database, {
      ...locations,
      async isOnline() {
        reportFailure();
        await complete;
        throw new Error('Connection lost');
      },
    }, config);
    const retry = failingCheck.accept(other.id, near);
    await attempted;
    const accepted = await dispatch.accept(other.id, near);
    finishFailure();
    await expect(retry).resolves.toEqual(accepted);
    await invariants();
  });

  test('tries the next rider in a cycle and reconsiders prior riders only after the retry boundary', async () => {
    await online(near, next);
    const ready = await order();
    const first = await reserve(ready.id);
    await due(first.id);
    await dispatch.expire(first.id);
    const second = await reserve(ready.id);
    expect([first.riderId, second.riderId]).toEqual([near, next]);
    expect(second.dispatchCycle).toBe(first.dispatchCycle);
    await due(second.id);
    await dispatch.expire(second.id);
    expect((await dispatch.dispatch(ready.id)).kind).toBe('retry');
    expect((await dispatch.dispatch(ready.id)).kind).toBe('early');
    await database.order.update({ where: { id: ready.id }, data: { nextDispatchAt: new Date(0) } });
    const thirdOffer = await reserve(ready.id);
    expect(thirdOffer).toMatchObject({ riderId: near, dispatchCycle: first.dispatchCycle + 1 });
    await invariants();
  });

  test('a READY HTTP transition survives enqueue failure and startup reconciliation recovers it', async () => {
    await online(near);
    let signalCount = 0;
    app = buildApp(async (id, at) => {
      signalCount++;
      expect(await database.order.findUnique({ where: { id } })).toMatchObject({ status: 'READY', nextDispatchAt: at });
      throw new Error('Queue unavailable');
    });
    const acceptedOrder = await order('ACCEPTED');
    await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    expect(signalCount).toBe(1);
    expect(await database.dispatchOffer.count({ where: { orderId: acceptedOrder.id } })).toBe(0);
    await startQueue();
    await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: acceptedOrder.id } }), Boolean);
    await invariants();
  });

  test('HTTP READY enqueues real asynchronous work and delayed expiration offers the next rider', async () => {
    await online(near, next);
    await startQueue(650);
    const acceptedOrder = await order('ACCEPTED');
    await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    await waitFor(
      () => database.dispatchOffer.findMany({ where: { orderId: acceptedOrder.id }, orderBy: { createdAt: 'asc' } }),
      offers => offers.length >= 2,
    );
    const offers = await database.dispatchOffer.findMany({
      where: { orderId: acceptedOrder.id }, orderBy: { createdAt: 'asc' },
    });
    expect(offers[0]).toMatchObject({ riderId: near, status: 'EXPIRED' });
    expect(offers[1]).toMatchObject({ riderId: next });
    await invariants();
  });

  test('reconciles an expired reservation even when no delayed job was created', async () => {
    await online(near, next);
    const first = await reserve((await order()).id);
    await due(first.id);
    await startQueue();
    await waitFor(
      () => database.dispatchOffer.findFirst({ where: { orderId: first.orderId, riderId: next } }), Boolean,
    );
    expect(await database.dispatchOffer.findUnique({ where: { id: first.id } })).toMatchObject({ status: 'EXPIRED' });
    await invariants();
  });

  test('a no-candidate BullMQ job schedules a delayed retry and finds a newly online rider', async () => {
    await startQueue();
    const acceptedOrder = await order('ACCEPTED');
    await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    const retry = await waitFor(
      () => database.order.findUniqueOrThrow({ where: { id: acceptedOrder.id } }),
      current => current.dispatchCycle >= 1,
    );
    expect(retry.nextDispatchAt).toBeInstanceOf(Date);
    await online(near);
    const offer = await waitFor(
      () => database.dispatchOffer.findFirst({ where: { orderId: acceptedOrder.id } }), Boolean,
    );
    expect(offer).toMatchObject({ riderId: near, dispatchCycle: expect.any(Number) });
    expect(offer!.dispatchCycle).toBeGreaterThanOrEqual(1);
    await invariants();
  });

  test('BullMQ retries a real transient Redis failure and duplicate jobs stay safe', async () => {
    await redis.set(geo, 'wrong Redis type');
    await startQueue();
    const ready = await order('ACCEPTED');
    await transition(ready.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    const scheduled = await database.order.findUniqueOrThrow({ where: { id: ready.id } });
    const jobId = `dispatch-${ready.id}-${scheduled.nextDispatchAt!.getTime()}`;
    await waitFor(() => observer!.getJob(jobId), job => (job?.attemptsMade ?? 0) >= 1);
    await redis.del(geo);
    await online(near);
    await observer!.add('dispatch', { id: ready.id }, { jobId: `duplicate-${ready.id}`, removeOnComplete: true });
    await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: ready.id } }), Boolean);
    await waitFor(() => observer!.getJob(jobId), job => job === undefined);
    await invariants();
  });

  function failPublication(nameToFail: 'dispatch' | 'expire') {
    const realAdd = Queue.prototype.add;
    let failures = 0;
    const interceptor = jest.spyOn(Queue.prototype, 'add').mockImplementation(function (this: Queue, name, data, options) {
      if (this.opts.prefix === queuePrefix && name === nameToFail) {
        failures++;
        return Promise.reject(new Error('Injected queue publication failure'));
      }
      return realAdd.call(this, name, data, options);
    });
    return { failures: () => failures, restore: () => interceptor.mockRestore() };
  }

  test('recovers a committed offer whose worker could not publish expiration', async () => {
    await online(near, next);
    await startQueue();
    const failure = failPublication('expire');
    const acceptedOrder = await order('ACCEPTED');
    await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    await waitFor(async () => failure.failures(), count => count > 0);
    const original = await database.dispatchOffer.findFirstOrThrow({ where: { orderId: acceptedOrder.id } });
    expect(original).toMatchObject({ riderId: near, status: 'PENDING' });
    expect(await observer!.getJob('expire-' + original.id)).toBeUndefined();
    await invariants();

    await due(original.id);
    failure.restore();
    await runtime!.reconcile();
    await waitFor(() => database.dispatchOffer.findFirst({
      where: { orderId: original.orderId, riderId: next, status: 'PENDING' },
    }), Boolean);
    expect(await database.dispatchOffer.findUnique({ where: { id: original.id } })).toMatchObject({ status: 'EXPIRED' });
    await invariants();
  });

  test('recovers committed expiration when its next dispatch publication fails', async () => {
    await online(near, next);
    await startQueue();
    const ready = await order('ACCEPTED');
    await transition(ready.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    const pending = await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: ready.id } }), Boolean);
    const expirationId = 'expire-' + pending!.id;
    const delayed = await waitFor(() => observer!.getJob(expirationId), Boolean);
    const failure = failPublication('dispatch');
    await due(pending!.id);
    await delayed!.promote();
    await waitFor(async () => failure.failures(), count => count > 0);
    expect(await database.dispatchOffer.findUnique({ where: { id: pending!.id } })).toMatchObject({ status: 'EXPIRED' });
    const current = await database.order.findUniqueOrThrow({ where: { id: ready.id } });
    expect(current).toMatchObject({ assignedRiderId: null, nextDispatchAt: expect.any(Date) });
    expect(await observer!.getJob(['dispatch', ready.id, current.nextDispatchAt!.getTime()].join('-'))).toBeUndefined();
    await invariants();

    failure.restore();
    await runtime!.reconcile();
    await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: ready.id, riderId: next } }), Boolean);
    await invariants();
  });

  test('preserves READY when the actual queue Redis connection cannot connect', async () => {
    const sockets = new Set<Socket>();
    // Hold the TCP connection without completing the Redis handshake.
    const unavailable = createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => unavailable.listen(0, '127.0.0.1', resolve));
    const address = unavailable.address();
    if (!address || typeof address === 'string') throw new Error('Expected local TCP address');
    const broken = createDispatchQueue(database, dispatch, {
      ...config, REDIS_URL: 'redis://127.0.0.1:' + address.port,
    }, logger, queuePrefix);
    try {
      await waitFor(async () => sockets.size, count => count > 0);
      app = buildApp(broken.scheduleDispatch);
      const acceptedOrder = await order('ACCEPTED');
      await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
      expect(await database.order.findUnique({ where: { id: acceptedOrder.id } })).toMatchObject({
        status: 'READY', nextDispatchAt: expect.any(Date),
      });
      expect(await database.dispatchOffer.count({ where: { orderId: acceptedOrder.id } })).toBe(0);
      await online(near);
      await startQueue();
      await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: acceptedOrder.id } }), Boolean);
    } finally {
      try {
        await broken.close();
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>(resolve => unavailable.close(() => resolve()));
      }
    }
    await invariants();
  });

  test('repeated early expiration moves preserve attempts and the same job eventually expires the offer', async () => {
    await online(near);
    const offer = await reserve((await order()).id);
    await startQueue();
    const id = 'expire-' + offer.id;
    await observer!.add('expire', { id: offer.id }, { jobId: id, attempts: 4, removeOnComplete: true });
    for (let expectedStarts = 1; expectedStarts <= 5; expectedStarts++) {
      const deferred = await waitFor(async () => {
        const job = await observer!.getJob(id);
        return job && await job.getState() === 'delayed' && job.attemptsStarted >= expectedStarts ? job : undefined;
      }, Boolean);
      expect(deferred!.attemptsMade).toBe(0);
      if (expectedStarts < 5) await deferred!.promote();
    }
    expect(await database.dispatchOffer.findUnique({ where: { id: offer.id } })).toMatchObject({ status: 'PENDING' });
    await due(offer.id);
    await (await observer!.getJob(id))!.changeDelay(20);
    await waitFor(() => database.dispatchOffer.findUnique({ where: { id: offer.id } }), row => row?.status === 'EXPIRED');
    await waitFor(() => observer!.getJob(id), job => !job);
    await observer!.add('expire', { id: offer.id }, { jobId: id, removeOnComplete: true });
    await waitFor(() => observer!.getJob(id), job => !job);
    await invariants();
  });

  test('rotates through more than 100 due orders and expired offers even before the first batch drains', async () => {
    const backlog = 103;
    const now = new Date(0);
    const ready = Array.from({ length: backlog * 2 }, (_unused, index) => ({
      id: randomUUID(), restaurantId, customerId, total: 50, status: 'READY' as const,
      paymentStatus: 'PAID' as const, items: [], deliveryLat: center.lat, deliveryLng: center.lng,
      idempotencyKey: randomUUID(), requestFingerprint: 'dispatch-backlog',
      nextDispatchAt: index % 2 ? now : null,
    }));
    const expiring = ready.slice(backlog).map(row => ({
      id: randomUUID(), riderId: near, orderId: row.id, dispatchCycle: 0, expiresAt: now,
    }));
    await database.$transaction([
      database.order.createMany({ data: ready }),
      database.riderProfile.update({ where: { userId: near }, data: { capacity: backlog, reservedCount: backlog } }),
      database.dispatchOffer.createMany({ data: expiring }),
    ]);

    const slowRetry = createDispatchService(database, locations, { ...config, DISPATCH_RETRY_DELAY_MS: 60000 });
    runtime = createDispatchQueue(database, slowRetry, config, logger, queuePrefix);
    observer = new Queue('rider-dispatch', { connection: redis, prefix: queuePrefix });
    await runtime.waitUntilReady();
    await runtime.reconcile();
    expect(await observer.getWaitingCount()).toBe(200);
    // With no active worker, the first 200 rows still qualify for reconciliation.
    await runtime.reconcile();
    expect(await observer.getWaitingCount()).toBe(206);
    runtime.start();
    await waitFor(async () => {
      const [expired, advanced] = await Promise.all([
        database.dispatchOffer.count({ where: { order: { customerId }, status: 'EXPIRED' } }),
        database.order.count({ where: { customerId, dispatchCycle: { gt: 0 } } }),
      ]);
      return { expired, advanced };
    }, counts => counts.expired === backlog && counts.advanced === ready.length, 12000);
    await invariants();
  }, 20000);

  test('a deduplicated dispatch with exhausted attempts can be republished using its original ID', async () => {
    await redis.set(geo, 'invalid Redis location type');
    await startQueue();
    const acceptedOrder = await order('ACCEPTED');
    await transition(acceptedOrder.id, 'READY', restaurantId, Role.RESTAURANT).expect(200);
    const ready = await database.order.findUniqueOrThrow({ where: { id: acceptedOrder.id } });
    const at = ready.nextDispatchAt!;
    const jobId = ['dispatch', ready.id, at.getTime()].join('-');
    await waitFor(() => observer!.getJob(jobId), job => (job?.attemptsMade ?? 0) > 0);
    await runtime!.scheduleDispatch(ready.id, at);
    expect((await observer!.getJob(jobId))?.attemptsMade).toBeGreaterThan(0);
    await waitFor(() => observer!.getJob(jobId), job => !job);
    expect(await database.dispatchOffer.count({ where: { orderId: ready.id } })).toBe(0);

    await redis.del(geo);
    await online(near);
    await runtime!.reconcile();
    await waitFor(() => database.dispatchOffer.findFirst({ where: { orderId: ready.id } }), Boolean);
    await invariants();
  });

  test('closes the worker and Redis connections and stops periodic reconciliation', async () => {
    runtime = createDispatchQueue(database, dispatch, {
      ...config, DISPATCH_RECONCILIATION_INTERVAL_MS: 30,
    }, logger, queuePrefix);
    observer = new Queue('rider-dispatch', { connection: redis, prefix: queuePrefix });
    runtime.start();
    await runtime.waitUntilReady();
    await waitFor(() => observer!.getWorkersCount(), count => count === 1);

    const disconnect = jest.spyOn(Redis.prototype, 'disconnect');
    await runtime.close();
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(2);
    await waitFor(() => observer!.getWorkersCount(), count => count === 0);
    const scan = jest.spyOn(database, '$queryRaw');
    const ready = await order();
    await sleep(120);
    expect(scan).not.toHaveBeenCalled();
    expect(await observer.getWaitingCount()).toBe(0);
    expect(await database.dispatchOffer.count({ where: { orderId: ready.id } })).toBe(0);
    expect(redis.status).toBe('ready');
    runtime = undefined;
  });

});
