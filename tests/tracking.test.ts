import 'dotenv/config';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { OrderStatus, PrismaClient, Role } from '@prisma/client';
import Redis from 'ioredis';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { createTokens } from '../src/auth/tokens';
import { loadConfig } from '../src/config';
import { createDispatchService } from '../src/dispatch/service';
import { apiRoutes } from '../src/http/api';
import { createLocationStorage } from '../src/locations/storage';
import { createTrackingRuntime } from '../src/tracking/runtime';
import { createTrackingService, type TrackingSnapshot } from '../src/tracking/service';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
type Frame = { event: string; data?: TrackingSnapshot };

function connect(url: string, orderId: string, authorization: string) {
  return new Promise<{
    frames: Frame[];
    headers: import('node:http').IncomingHttpHeaders;
    wait: (event: string, predicate?: (data: TrackingSnapshot) => boolean) => Promise<Frame>;
    ended: Promise<void>;
    destroy: () => void;
  }>((resolve, reject) => {
    const client = get(`${url}/api/orders/${orderId}/track`, {
      agent: false, headers: { Authorization: authorization },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Unexpected tracking HTTP status ${response.statusCode}`));
        return;
      }
      const events = new EventEmitter();
      const frames: Frame[] = [];
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const message = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const [event, data] = message.split('\n');
          if (event?.startsWith(':')) {
            frames.push({ event: 'heartbeat' });
          } else {
            frames.push({ event: event!.slice(7), data: JSON.parse(data!.slice(6)) });
          }
          events.emit('frame');
        }
      });
      response.on('error', () => {});
      const ended = new Promise<void>(done => response.once('close', done));
      resolve({
        frames, headers: response.headers, ended,
        wait(event, predicate) {
          return new Promise<Frame>((done, fail) => {
            const cleanup = () => {
              clearTimeout(timeout);
              events.off('frame', check);
            };
            const check = () => {
              const frame = frames.find(candidate => candidate.event === event
                && (!predicate || (candidate.data && predicate(candidate.data))));
              if (frame) {
                cleanup();
                done(frame);
              }
            };
            const timeout = setTimeout(() => {
              cleanup();
              fail(new Error(`No SSE ${event} event. Received: ${frames.map(frame => frame.event).join(', ')}`));
            }, 3500);
            events.on('frame', check);
            check();
          });
        },
        destroy() { response.destroy(); client.destroy(); },
      });
    });
    client.on('error', reject);
  });
}

integration('M5 PostgreSQL, Redis Pub/Sub and SSE', () => {
  const prefix = `tomato:test:${randomUUID()}`;
  const geo = `${prefix}:riders:geo`;
  const seen = `${prefix}:riders:last-seen`;
  const customer = randomUUID();
  const other = randomUUID();
  const restaurant = randomUUID();
  const rider = randomUUID();
  const point = { lat: 25.5941, lng: 85.1376 };
  const moved = { lat: 25.596, lng: 85.14 };
  const logger = pino({ level: 'silent' });
  const secret = randomBytes(32).toString('hex');
  const tokens = createTokens(secret, 86400);
  const paymentSecret = randomBytes(32).toString('hex');
  const config = loadConfig({
    DATABASE_URL: databaseUrl ?? 'postgresql://localhost/postgres',
    REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    JWT_SECRET: secret,
    PAYMENT_WEBHOOK_SECRET: paymentSecret,
    TRACKING_HEARTBEAT_MS: '40',
    TRACKING_REFRESH_MS: '60000',
  });

  let database: PrismaClient;
  let redis: Redis;
  let locations: ReturnType<typeof createLocationStorage>;
  let runtime: ReturnType<typeof createTrackingRuntime>;
  let server: Server;
  let url: string;
  let clients: Awaited<ReturnType<typeof connect>>[] = [];
  const orderOwner = { in: [customer, other] };

  beforeAll(async () => {
    if (!new URL(databaseUrl!).searchParams.get('schema')?.startsWith('tomato_test_')) {
      throw new Error('Use a tomato_test_ PostgreSQL schema');
    }
    database = new PrismaClient({ datasourceUrl: databaseUrl });
    redis = new Redis(config.REDIS_URL, {
      lazyConnect: true, enableOfflineQueue: false, commandTimeout: 1500, maxRetriesPerRequest: 1,
    });
    redis.on('error', () => {});
    await redis.connect();
    locations = createLocationStorage(redis, prefix);
    await database.$transaction([
      database.user.createMany({
        data: [
          { id: customer, role: Role.CUSTOMER }, { id: other, role: Role.CUSTOMER },
          { id: restaurant, role: Role.RESTAURANT }, { id: rider, role: Role.RIDER },
        ].map(actor => ({ ...actor, email: `${actor.id}@tracking.test.invalid` })),
      }),
      database.restaurantProfile.create({ data: { userId: restaurant, ...point } }),
      database.riderProfile.create({ data: { userId: rider, capacity: 3 } }),
    ]);
  });

  async function waitFor<T>(read: () => Promise<T>, predicate: (value: T) => boolean) {
    const deadline = Date.now() + 2500;
    do {
      const result = await read();
      if (predicate(result)) return result;
      await sleep(15);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for tracking condition');
  }

  async function start(refreshMs = config.TRACKING_REFRESH_MS) {
    runtime = createTrackingRuntime(database, redis, locations, { ...config, TRACKING_REFRESH_MS: refreshMs }, logger, prefix);
    const api = apiRoutes(config, database, redis, logger, prefix, undefined, runtime);
    server = createServer(createApp({
      logger, checks: { postgres: () => database.$queryRaw`SELECT 1`, redis: () => redis.ping() }, api,
    }));
    runtime.start();
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await waitFor(() => redis.publish(`${prefix}:tracking:probe`, 'refresh'), count => count === 1);
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await runtime?.close();
    for (const stream of clients) stream.destroy();
    clients = [];
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    if (redis?.status === 'ready') await redis.del(geo, seen);
    if (database) {
      await database.$transaction([
        database.dispatchOffer.deleteMany({ where: { order: { customerId: orderOwner } } }),
        database.paymentEvent.deleteMany({ where: { order: { customerId: orderOwner } } }),
        database.order.deleteMany({ where: { customerId: orderOwner } }),
        database.riderProfile.update({ where: { userId: rider }, data: { reservedCount: 0, assignedCount: 0 } }),
      ]);
    }
  });

  afterAll(async () => {
    try {
      if (database) {
        await database.$transaction([
          database.riderProfile.deleteMany({ where: { userId: rider } }),
          database.restaurantProfile.deleteMany({ where: { userId: restaurant } }),
          database.user.deleteMany({ where: { id: { in: [customer, other, restaurant, rider] } } }),
        ]);
      }
    } finally {
      redis?.disconnect();
      await database?.$disconnect();
    }
  });

  function auth(id: string = customer, role: Role = Role.CUSTOMER) {
    return `Bearer ${tokens.issue({ id, role })}`;
  }
  function createOrder(status: OrderStatus = OrderStatus.PLACED, customerId = customer, assigned = false) {
    return database.order.create({
      data: {
        customerId, restaurantId: restaurant, status, total: 30, items: [],
        paymentStatus: status === OrderStatus.PLACED ? 'PENDING' : 'PAID',
        assignedRiderId: assigned ? rider : null, assignedAt: assigned ? new Date() : null,
        deliveryLat: 25.62, deliveryLng: 85.17, idempotencyKey: randomUUID(), requestFingerprint: 'tracking-test',
      },
    });
  }

  function transition(id: string, status: OrderStatus, actor: string, role: Role) {
    return request(url).post(`/api/orders/${id}/status`).set('Authorization', auth(actor, role)).send({ status });
  }

  function ping(coordinates = moved) {
    return request(url).post(`/api/riders/${rider}/location`).set('Authorization', auth(rider, Role.RIDER)).send(coordinates);
  }

  function pay(orderId: string, eventId: string = randomUUID()) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount: 30 } });
    const signature = createHmac('sha256', paymentSecret).update(timestamp + '.').update(body).digest('hex');
    return request(url).post('/api/payments/webhook').type('json')
      .set('X-Signature', 't=' + timestamp + ',v1=' + signature).send(body);
  }

  async function stream(orderId: string, owner = customer) {
    const client = await connect(url, orderId, auth(owner));
    clients.push(client);
    return client;
  }

  async function assign(orderId: string) {
    await locations.write([{ id: rider, ...point }]);
    const worker = createDispatchService(database, locations, config);
    const result = await worker.dispatch(orderId);
    if (result.kind !== 'offered') throw new Error('Expected dispatch offer');
    await request(url).post(`/api/riders/${rider}/offers/${result.offer.id}/accept`)
      .set('Authorization', auth(rider, Role.RIDER)).expect(200);
  }

  test('distinguishes missing, stale, unavailable, delivered and cancelled tracking data', async () => {
    const now = 1800000000000;
    const tracking = createTrackingService(database, locations, config, () => now);
    const unassigned = await createOrder();
    const active = await createOrder(OrderStatus.READY, customer, true);
    const delivered = await createOrder(OrderStatus.DELIVERED, customer, true);
    const cancelled = await createOrder(OrderStatus.CANCELLED);
    const deliveredAt = new Date(now - 100);
    await database.order.update({ where: { id: delivered.id }, data: { deliveredAt } });

    expect(await tracking.getSnapshot(unassigned.id)).toMatchObject({
      rider_id: null, rider_online: null, rider_location: null, eta_seconds: null,
    });
    expect(await tracking.getSnapshot(active.id)).toMatchObject({
      rider_online: false, rider_location: null, eta_seconds: null, expected_arrival_at: null,
    });
    await locations.write([{ id: rider, ...point }], now - 60000);
    expect(await tracking.getSnapshot(active.id)).toMatchObject({
      rider_online: false, rider_location: { last_seen_at: new Date(now - 60000).toISOString() },
      eta_seconds: null, expected_arrival_at: null,
    });
    await redis.del(geo);
    await redis.set(geo, 'broken geo key');
    expect(await tracking.getSnapshot(active.id)).toMatchObject({
      rider_online: null, rider_location: null, eta_seconds: null, estimated_arrival_at: null,
    });
    expect(await tracking.getSnapshot(delivered.id)).toMatchObject({
      rider_id: rider, rider_online: null, rider_location: null, eta_seconds: 0,
      estimated_arrival_at: deliveredAt.toISOString(),
    });
    expect(await tracking.getSnapshot(cancelled.id)).toMatchObject({ status: 'CANCELLED', eta_seconds: null });
  });

  test('concurrent initialization persists one stable baseline without overwriting it', async () => {
    const now = 1800000000000;
    const active = await createOrder(OrderStatus.READY, customer, true);
    await locations.write([{ id: rider, ...point }], now);
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => {
      const tracking = createTrackingService(database, locations, config, () => now + index * 100);
      return tracking.getSnapshot(active.id);
    }));
    const stored = await database.order.findUniqueOrThrow({ where: { id: active.id } });
    expect(stored.expectedArrivalAt).toBeInstanceOf(Date);
    expect(new Set(results.map(snapshot => snapshot?.expected_arrival_at)))
      .toEqual(new Set([stored.expectedArrivalAt!.toISOString()]));
    await locations.write([{ id: rider, ...moved }], now + 1000);
    const later = await createTrackingService(database, locations, config, () => now + 1000).getSnapshot(active.id);
    expect(later?.expected_arrival_at).toBe(stored.expectedArrivalAt!.toISOString());
    expect(later?.eta_seconds).not.toBe(results[0]?.eta_seconds);
  });

  test('authorizes only the owning customer before sending SSE headers', async () => {
    await start();
    const order = await createOrder();
    const path = `/api/orders/${order.id}/track`;
    await request(url).get(path).expect(401);
    await request(url).get(path).set('Authorization', 'Bearer invalid').expect(401);
    await request(url).get(path).set('Authorization', auth(other)).expect(403);
    await request(url).get(path).set('Authorization', auth(rider, Role.RIDER)).expect(403);
    await request(url).get(path).set('Authorization', auth(restaurant, Role.RESTAURANT)).expect(403);
    await request(url).get(`/api/orders/${randomUUID()}/track`).set('Authorization', auth()).expect(404);
    await request(url).get('/api/orders/invalid/track').set('Authorization', auth()).expect(400);
  });

  test('sends authoritative headers and an initial snapshot, then closes after cancellation', async () => {
    await start();
    const order = await createOrder();
    const client = await stream(order.id);
    expect(client.headers).toMatchObject({
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no',
    });
    expect((await client.wait('snapshot')).data).toEqual({
      order_id: order.id, status: 'PLACED', payment_status: 'PENDING', dispatch_status: 'UNASSIGNED',
      rider_id: null, rider_location: null, rider_online: null, eta_seconds: null,
      estimated_arrival_at: null, expected_arrival_at: null, updated_at: order.createdAt.toISOString(),
    });
    await client.wait('heartbeat');
    await transition(order.id, OrderStatus.CANCELLED, customer, Role.CUSTOMER).expect(200);
    expect((await client.wait('status', value => value.status === 'CANCELLED')).data?.eta_seconds).toBeNull();
    await client.ended;
    const reopened = await stream(order.id);
    expect((await reopened.wait('snapshot')).data?.status).toBe('CANCELLED');
    await reopened.ended;
  });

  test('publishes assignment, status, location and delivery with a stable dispatch-time baseline', async () => {
    await start();
    const order = await createOrder(OrderStatus.READY);
    const client = await stream(order.id);
    expect((await client.wait('snapshot')).data?.rider_id).toBeNull();
    const publish = redis.publish.bind(redis);
    jest.spyOn(redis, 'publish').mockImplementationOnce(async (channel, message) => {
      const committed = await database.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(committed.assignedRiderId).toBe(rider);
      return publish(channel, message);
    });
    await assign(order.id);
    const assigned = (await client.wait('assignment')).data!;
    expect(assigned).toMatchObject({
      rider_id: rider, rider_online: true, status: 'READY', eta_seconds: expect.any(Number),
      expected_arrival_at: expect.any(String),
    });
    expect(await database.order.findUnique({ where: { id: order.id } })).toMatchObject({
      expectedArrivalAt: new Date(assigned.expected_arrival_at!),
    });

    await ping().expect(200);
    const location = (await client.wait('location')).data!;
    expect(location.rider_location?.lat).toBeCloseTo(moved.lat, 4);
    expect(location.eta_seconds).not.toBe(assigned.eta_seconds);
    expect(location.expected_arrival_at).toBe(assigned.expected_arrival_at);

    jest.spyOn(redis, 'publish').mockImplementationOnce(async (channel, message) => {
      const committed = await database.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(committed.status).toBe('PICKED_UP');
      return publish(channel, message);
    });
    await transition(order.id, OrderStatus.PICKED_UP, rider, Role.RIDER).expect(200);
    const pickedUp = (await client.wait('status', value => value.status === 'PICKED_UP')).data!;
    expect(pickedUp.eta_seconds).toBeLessThan(location.eta_seconds!);
    expect(pickedUp.expected_arrival_at).toBe(assigned.expected_arrival_at);
    await transition(order.id, OrderStatus.DELIVERED, rider, Role.RIDER).expect(200);
    expect((await client.wait('status', value => value.status === 'DELIVERED')).data).toMatchObject({
      rider_id: rider, rider_location: null, eta_seconds: 0, expected_arrival_at: assigned.expected_arrival_at,
    });
    await client.ended;
  });

  test('fans out to multiple subscribers and both active orders, without leaking into an unrelated order', async () => {
    await start();
    const first = await createOrder(OrderStatus.READY);
    const second = await createOrder(OrderStatus.READY, other);
    const third = await createOrder(OrderStatus.PLACED, other);
    await assign(first.id);
    await assign(second.id);
    const firstClient = await stream(first.id);
    const duplicate = await stream(first.id);
    const secondClient = await stream(second.id, other);
    const unrelated = await stream(third.id, other);
    await Promise.all([firstClient, duplicate, secondClient, unrelated].map(client => client.wait('snapshot')));
    await ping().expect(200);
    for (const [client, id] of [[firstClient, first.id], [duplicate, first.id], [secondClient, second.id]] as const) {
      const frame = await client.wait('location');
      expect(frame.data?.order_id).toBe(id);
      expect(frame.data?.rider_location?.lat).toBeCloseTo(moved.lat, 4);
    }
    await unrelated.wait('heartbeat');
    expect(unrelated.frames.filter(frame => frame.data).map(frame => frame.data?.order_id)).toEqual([third.id]);

    const before = firstClient.frames.filter(frame => frame.event === 'location').length;
    const newer = Date.now() + 10000;
    const [accepted] = await locations.write([{ id: rider, ...moved }], newer);
    expect(accepted).toMatchObject({ accepted: true, lastSeenAt: newer });
    const [ignored] = await locations.write([{ id: rider, ...point }], newer - 1);
    expect(ignored).toMatchObject({ accepted: false, lastSeenAt: newer });
    expect(ignored?.lat).toBeCloseTo(moved.lat, 4);
    const publish = jest.spyOn(redis, 'publish');
    const lookup = jest.spyOn(database.order, 'findMany');
    await ping(point).expect(200);
    expect(publish).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(firstClient.frames.filter(frame => frame.event === 'location')).toHaveLength(before);
  });

  test('does not lose an update committed while the initial snapshot is in flight', async () => {
    await start();
    const order = await createOrder();
    const getSnapshot = runtime.service.getSnapshot;
    let captured!: () => void;
    let release!: () => void;
    const initialRead = new Promise<void>(resolve => { captured = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    jest.spyOn(runtime.service, 'getSnapshot').mockImplementationOnce(async orderId => {
      const snapshot = await getSnapshot(orderId);
      captured();
      await gate;
      return snapshot;
    });
    const client = await stream(order.id);
    try {
      await initialRead;
      await transition(order.id, OrderStatus.CANCELLED, customer, Role.CUSTOMER).expect(200);
    } finally {
      release();
    }
    expect((await client.wait('snapshot')).data?.status).toBe('PLACED');
    expect((await client.wait('status', value => value.status === 'CANCELLED')).data?.order_id).toBe(order.id);
    await client.ended;
  });

  test('recovers missed Pub/Sub messages, reconnects with current state, and stops snapshots after disconnect', async () => {
    await start(55);
    const order = await createOrder(OrderStatus.ACCEPTED);
    const first = await stream(order.id);
    await first.wait('snapshot');
    // Bypass publishing to simulate a committed mutation whose notification was lost.
    await database.order.update({ where: { id: order.id }, data: { status: 'READY', readyAt: new Date() } });
    expect((await first.wait('status', value => value.status === 'READY')).data?.status).toBe('READY');
    first.destroy();
    await first.ended;

    const second = await stream(order.id);
    expect((await second.wait('snapshot')).data?.status).toBe('READY');
    second.destroy();
    await second.ended;
    const reads = jest.spyOn(runtime.service, 'getSnapshot');
    // Give server-side socket close handlers and multiple periodic ticks time to run.
    await sleep(160);
    expect(reads).not.toHaveBeenCalled();
  });

  test('a later fresh ping sets a missing baseline without an SSE subscriber', async () => {
    await start();
    const order = await createOrder(OrderStatus.READY, customer, true);
    expect((await runtime.service.getSnapshot(order.id))?.expected_arrival_at).toBeNull();
    await ping().expect(200);
    const stored = await database.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.expectedArrivalAt).toBeInstanceOf(Date);
    await ping(point).expect(200);
    const later = await database.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(later.expectedArrivalAt).toEqual(stored.expectedArrivalAt);
  });

  test('resubscribes on Redis reconnect and recovers state committed during notification failure', async () => {
    await start();
    const order = await createOrder(OrderStatus.PLACED);
    const client = await stream(order.id);
    await client.wait('snapshot');
    const connectionIds = async () => String(await redis.client('LIST', 'TYPE', 'PUBSUB')).split('\n')
      .filter(line => line.includes('name=' + prefix + ':tracking-subscriber '))
      .map(line => /(?:^| )id=(\d+)/.exec(line)?.[1]);
    const [original] = await connectionIds();
    expect(original).toBeDefined();
    const outage = jest.spyOn(redis, 'publish').mockRejectedValueOnce(new Error('Lost publication'));
    await transition(order.id, OrderStatus.CANCELLED, customer, Role.CUSTOMER).expect(200);
    expect(await database.order.findUnique({ where: { id: order.id } })).toMatchObject({ status: 'CANCELLED' });
    expect(outage).toHaveBeenCalled();
    outage.mockRestore();
    await redis.client('KILL', 'ID', original!);
    await waitFor(connectionIds, ids => ids.length === 1 && ids[0] !== original);
    expect((await client.wait('status', value => value.status === 'CANCELLED')).data?.order_id).toBe(order.id);
    await client.ended;
  });

  test('shutdown closes streams, unsubscribes, and stops periodic reads', async () => {
    await start(40);
    const order = await createOrder();
    const client = await stream(order.id);
    await client.wait('snapshot');
    await runtime.close();
    await client.ended;
    expect(await redis.publish(`${prefix}:tracking:${order.id}`, 'refresh')).toBe(0);
    const reads = jest.spyOn(runtime.service, 'getSnapshot');
    await sleep(120);
    expect(reads).not.toHaveBeenCalled();
  });

  test('publishes a payment only after both rows commit and does not notify for replay', async () => {
    await start();
    const order = await createOrder();
    const subscriber = await stream(order.id);
    await subscriber.wait('snapshot');
    const eventId = randomUUID();
    const publish = redis.publish.bind(redis);
    const notifications = jest.spyOn(redis, 'publish').mockImplementationOnce(async (channel, message) => {
      expect(await database.paymentEvent.findUnique({ where: { id: eventId } })).toMatchObject({ orderId: order.id });
      expect(await database.order.findUnique({ where: { id: order.id } })).toMatchObject({ paymentStatus: 'PAID' });
      return publish(channel, message);
    });
    await pay(order.id, eventId).expect(200, { received: true });
    expect((await subscriber.wait('status', snapshot => snapshot.payment_status === 'PAID')).data)
      .toMatchObject({ order_id: order.id, status: 'PLACED' });
    await pay(order.id, eventId).expect(409);
    expect(notifications).toHaveBeenCalledTimes(1);
  });

  test('assignment, payment and ping still succeed when notification dependencies fail', async () => {
    await start();
    const awaitingPayment = await createOrder();
    const awaitingRider = await createOrder(OrderStatus.READY);
    const publication = jest.spyOn(redis, 'publish').mockRejectedValue(new Error('Redis publication unavailable'));
    await pay(awaitingPayment.id).expect(200, { received: true });
    await assign(awaitingRider.id);
    const firstPing = await ping().expect(200);
    expect(publication).toHaveBeenCalledTimes(3);
    expect(await database.order.findUnique({ where: { id: awaitingPayment.id } })).toMatchObject({ paymentStatus: 'PAID' });
    expect(await database.order.findUnique({ where: { id: awaitingRider.id } })).toMatchObject({ assignedRiderId: rider });
    expect(await locations.get(rider)).toMatchObject({ lastSeenAt: Date.parse(firstPing.body.last_seen_at) });

    jest.spyOn(database.order, 'findMany').mockRejectedValueOnce(new Error('Active-order lookup unavailable'));
    const secondPing = await ping(point).expect(200);
    expect(publication).toHaveBeenCalledTimes(3);
    expect(await locations.get(rider)).toMatchObject({ lastSeenAt: Date.parse(secondPing.body.last_seen_at) });
  });

  test('periodic refresh reaches more than 25 orders and skips a terminal order after closing it', async () => {
    await start(70);
    const orders = await Promise.all(Array.from({ length: 27 }, () => createOrder()));
    const subscribers = await Promise.all(orders.map(order => stream(order.id)));
    await Promise.all(subscribers.map(client => client.wait('snapshot')));
    const reads = jest.spyOn(runtime.service, 'getSnapshot');

    // No Pub/Sub notification accompanies this update, so every subscriber depends on periodic refresh.
    await database.order.updateMany({
      where: { id: { in: orders.map(order => order.id) } },
      data: { paymentStatus: 'PAID' },
    });
    const refreshed = await Promise.all(subscribers.map(client =>
      client.wait('status', snapshot => snapshot.payment_status === 'PAID')));
    expect(refreshed.map(frame => frame.data?.order_id)).toEqual(orders.map(order => order.id));

    const [closed, remaining] = orders;
    const [closedClient, remainingClient] = subscribers;
    await transition(closed!.id, OrderStatus.CANCELLED, customer, Role.CUSTOMER).expect(200);
    expect((await closedClient!.wait('status', snapshot => snapshot.status === 'CANCELLED')).data?.order_id).toBe(closed!.id);
    await closedClient!.ended;
    reads.mockClear();
    await redis.publish(prefix + ':tracking:' + closed!.id, 'refresh');
    await database.order.update({ where: { id: remaining!.id }, data: { status: 'ACCEPTED' } });
    await remainingClient!.wait('status', snapshot => snapshot.status === 'ACCEPTED');
    expect(reads).not.toHaveBeenCalledWith(closed!.id);
    for (const [index, client] of subscribers.entries()) {
      expect(new Set(client.frames.flatMap(frame => frame.data ? [frame.data.order_id] : [])))
        .toEqual(new Set([orders[index]!.id]));
    }
  });

});
