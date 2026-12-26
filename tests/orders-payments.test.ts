import 'dotenv/config';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient, Role, type Order } from '@prisma/client';
import Redis from 'ioredis';
import pino from 'pino';
import request from 'supertest';
import { ZodArray } from 'zod';
import { createApp } from '../src/app';
import { createTokens } from '../src/auth/tokens';
import { loadConfig } from '../src/config';
import { apiRoutes } from '../src/http/api';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('orders and payments with PostgreSQL', () => {
  const logger = pino({ level: 'silent' });
  const jwtSecret = randomBytes(32).toString('hex');
  const paymentSecret = randomBytes(32).toString('hex');
  const roles = {
    customer: Role.CUSTOMER, other: Role.CUSTOMER, restaurant: Role.RESTAURANT,
    rider: Role.RIDER, otherRider: Role.RIDER, admin: Role.ADMIN,
  };
  const ids = {
    customer: randomUUID(), other: randomUUID(), restaurant: randomUUID(),
    rider: randomUUID(), otherRider: randomUUID(), admin: randomUUID(),
  };
  const tokens = createTokens(jwtSecret, 86400);
  let database: PrismaClient;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  const demoIds = { customers: [] as string[], restaurants: [] as string[], riders: [] as string[] };
  const locationsPrefix = 'tomato-test-demo-' + randomUUID();
  const createPayload = {
    restaurant_id: ids.restaurant,
    items: [{ name: 'Pizza', quantity: 3, price: 0.1 }, { name: 'Sauce', quantity: 1, price: 0.2 }],
    delivery_location: { lat: 25.5941, lng: 85.1376 },
  };

  beforeAll(async () => {
    if (!new URL(databaseUrl!).searchParams.get('schema')?.startsWith('tomato_test_')) {
      throw new Error('Use a tomato_test_ PostgreSQL schema');
    }
    const config = loadConfig({
      DATABASE_URL: databaseUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL,
      JWT_SECRET: jwtSecret,
      PAYMENT_WEBHOOK_SECRET: paymentSecret,
      DEMO_ENABLED: 'true',
    });
    database = new PrismaClient({ datasourceUrl: config.DATABASE_URL });
    redis = new Redis(config.REDIS_URL, { lazyConnect: true });
    await database.$transaction([
      database.user.createMany({
        data: (Object.keys(ids) as (keyof typeof ids)[]).map(key => ({
          id: ids[key], role: roles[key], email: `${ids[key]}@test.invalid`,
        })),
      }),
      database.restaurantProfile.create({ data: { userId: ids.restaurant, lat: 25.5941, lng: 85.1376 } }),
      database.riderProfile.createMany({
        data: [ids.rider, ids.otherRider].map(userId => ({ userId, capacity: 2 })),
      }),
    ]);
    app = createApp({
      logger, checks: { postgres: () => database.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      api: apiRoutes(config, database, redis, logger, locationsPrefix),
    });
  });

  afterAll(async () => {
    try {
      if (database) {
        const customerId = { in: [ids.customer, ids.other, ...demoIds.customers] };
        await database.$transaction([
          database.paymentEvent.deleteMany({ where: { order: { customerId } } }),
          database.order.deleteMany({ where: { customerId } }),
          database.riderProfile.deleteMany({ where: { userId: { in: [ids.rider, ids.otherRider, ...demoIds.riders] } } }),
          database.restaurantProfile.deleteMany({ where: { userId: { in: [ids.restaurant, ...demoIds.restaurants] } } }),
          database.user.deleteMany({ where: { id: { in: [...Object.values(ids), ...Object.values(demoIds).flat()] } } }),
        ]);
        if (demoIds.riders.length) {
          await redis.del(locationsPrefix + ':riders:geo', locationsPrefix + ':riders:last-seen');
        }
      }
    } finally {
      redis?.disconnect();
      await database?.$disconnect();
    }
  });

  function authorization(actor: keyof typeof ids) {
    return `Bearer ${tokens.issue({ id: ids[actor], role: roles[actor] })}`;
  }

  function create(key = randomUUID() as string, payload: object | string = createPayload, actor: keyof typeof ids = 'customer') {
    return request(app).post('/api/orders').set('Authorization', authorization(actor))
      .set('Idempotency-Key', key).type('json').send(payload);
  }
  async function newOrder() {
    const { body } = await create().expect(201);
    return body.id as string;
  }
  function status(id: string, state: string, actor: keyof typeof ids) {
    return request(app).post(`/api/orders/${id}/status`).set('Authorization', authorization(actor)).send({ status: state });
  }
  function read(id: string, actor: keyof typeof ids) {
    return request(app).get(`/api/orders/${id}`).set('Authorization', authorization(actor));
  }
  function event(id: string, amount = 0.5, eventId: string = randomUUID()) {
    return JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: id, amount } });
  }
  function signature(raw: string, timestamp = String(Math.floor(Date.now() / 1000))) {
    const hash = createHmac('sha256', paymentSecret).update(`${timestamp}.`).update(raw).digest('hex');
    return `t=${timestamp},v1=${hash}`;
  }
  function pay(raw: string, header: string | null = signature(raw)) {
    const call = request(app).post('/api/payments/webhook').type('json').send(raw);
    return header === null ? call : call.set('X-Signature', header);
  }
  function stored(id: string) {
    return database.order.findUniqueOrThrow({ where: { id } });
  }
  function checkPaid(order: Order, status: string, refundRequired: boolean) {
    expect(order).toMatchObject({ status, paymentStatus: 'PAID', refundRequired, paidAt: expect.any(Date) });
  }

  test('demo payment is scoped to the session and uses the order total exactly once', async () => {
    type DemoActor = { id: string; token: string };
    async function start() {
      const { body } = await request(app).post('/api/demo/sessions').send({}).expect(201);
      const { customer, restaurant, riders } = body as { customer: DemoActor; restaurant: DemoActor; riders: DemoActor[] };
      demoIds.customers.push(customer.id);
      demoIds.restaurants.push(restaurant.id);
      demoIds.riders.push(...riders.map(rider => rider.id));
      expect(body.riders).toHaveLength(2);
      expect(body.riders).toEqual(expect.arrayContaining([expect.objectContaining({ capacity: 2 })]));
      return { customer, restaurant };
    }
    const first = await start();
    const second = await start();
    function createDemoOrder(restaurantId: string) {
      return request(app).post('/api/orders').set('Authorization', 'Bearer ' + first.customer.token)
        .set('Idempotency-Key', randomUUID()).send({ ...createPayload, restaurant_id: restaurantId });
    }
    await createDemoOrder(second.restaurant.id).expect(403);
    const { body: order } = await createDemoOrder(first.restaurant.id).expect(201);
    const path = '/api/demo/orders/' + order.id + '/pay';
    await request(app).post(path).expect(401);
    await request(app).post(path).set('Authorization', authorization('customer')).expect(403);
    await request(app).post(path).set('Authorization', 'Bearer ' + second.customer.token).expect(404);
    await request(app).post(path).set('Authorization', 'Bearer ' + first.customer.token).expect(200, { received: true });
    await request(app).post(path).set('Authorization', 'Bearer ' + first.customer.token).expect(409);
    const events = await database.paymentEvent.findMany({ where: { orderId: order.id } });
    expect(events.map(event => event.amount.toNumber())).toEqual([order.total]);
  });

  test('creates the exact summary and stores exact decimal totals and the snapshot', async () => {
    const { body } = await create().expect(201);
    expect(body).toEqual({
      id: expect.any(String), status: 'PLACED', total: 0.5,
      payment_status: 'PENDING', dispatch_status: 'UNASSIGNED', rider_id: null,
    });
    const row = await stored(body.id);
    expect(row.total.toString()).toBe('0.5');
    expect(row.items).toEqual(createPayload.items);
    expect(row.deliveryLat).toBe(createPayload.delivery_location.lat);
    expect(row.deliveryLng).toBe(createPayload.delivery_location.lng);
  });

  test('rejects oversized items before invoking the Zod array parser', async () => {
    const parseArray = jest.spyOn(ZodArray.prototype, '_parse');
    try {
      for (const item of [createPayload.items[0], null]) {
        await create(randomUUID(), { ...createPayload, items: Array(51).fill(item) }).expect(400, {
          error: { code: 'INVALID_INPUT', message: 'Request validation failed' },
        });
      }
      expect(parseArray).not.toHaveBeenCalled();
    } finally {
      parseArray.mockRestore();
    }
  });

  test('preserves errors for malformed JSON, items and monetary values', async () => {
    await create(randomUUID(), '{"items":[').expect(400, {
      error: { code: 'INVALID_BODY', message: 'Invalid JSON request body' },
    });
    await create(randomUUID(), { ...createPayload, items: { length: 51 } }).expect(400, {
      error: { code: 'INVALID_INPUT', message: 'Request validation failed' },
    });
    await create(randomUUID(), {
      ...createPayload, items: Array(51).fill({ ...createPayload.items[0], price: 0.123 }),
    }).expect(400, {
      error: { code: 'INVALID_AMOUNT', message: 'Invalid monetary value' },
    });
  });

  test('accepts and persists exactly 50 valid items', async () => {
    const items = Array(50).fill(createPayload.items[0]);
    const { body } = await create(randomUUID(), { ...createPayload, items }).expect(201);
    expect(body.total).toBe(15);
    expect((await stored(body.id)).items).toEqual(items);
  });

  test('requires a key, a valid key format and a CUSTOMER token', async () => {
    await request(app).post('/api/orders').set('Authorization', authorization('customer')).send(createPayload).expect(400);
    await create('key,duplicate').expect(400);
    await create('x'.repeat(129)).expect(400);
    await create(randomUUID(), createPayload, 'restaurant').expect(403);
    await request(app).post('/api/orders').send(createPayload).expect(401);
  });

  test.each([
    ['empty items', { items: [] }],
    ['noninteger quantity', { items: [{ name: 'Pizza', quantity: 1.1, price: 10 }] }],
    ['overlarge quantity', { items: [{ name: 'Pizza', quantity: 1001, price: 10 }] }],
    ['overlong name', { items: [{ name: 'x'.repeat(121), quantity: 1, price: 10 }] }],
    ['invalid precision', { items: [{ name: 'Pizza', quantity: 1, price: 0.123 }] }],
    ['zero total', { items: [{ name: 'Pizza', quantity: 1, price: 0 }] }],
    ['overflowing total', { items: [{ name: 'Pizza', quantity: 2, price: 9999999999.99 }] }],
    ['invalid coordinates', { delivery_location: { lat: 90, lng: 0 } }],
    ['invalid restaurant UUID', { restaurant_id: 'invalid' }],
  ])('rejects %s', async (_label, patch) => {
    await create(randomUUID(), { ...createPayload, ...patch }).expect(400);
  });

  test('rejects precision lost by JSON parsing and returns 404 for a missing restaurant', async () => {
    const raw = JSON.stringify(createPayload).replace('"price":0.1', '"price":0.10000000000000000001');
    await create(randomUUID(), raw).expect(400);
    await create(randomUUID(), { ...createPayload, restaurant_id: randomUUID() }).expect(404);
  });

  test('normalizes equivalent requests, rejects key conflicts and scopes keys to the customer', async () => {
    const key = randomUUID();
    const first = await create(key).expect(201);
    const equivalent = {
      delivery_location: { lng: 85.1376, lat: 25.5941 },
      items: [{ price: 0.1, quantity: 3, name: ' Pizza ' }, { quantity: 1, name: 'Sauce', price: 0.2 }],
      restaurant_id: ids.restaurant.toUpperCase(),
    };
    const retry = await create(key, equivalent).expect(200);
    expect(retry.body).toEqual(first.body);
    await create(key, { ...createPayload, items: [...createPayload.items].reverse() }).expect(409);
    const other = await create(key, createPayload, 'other').expect(201);
    expect(other.body.id).not.toBe(first.body.id);
  });

  test('creates one row for 24 concurrent identical requests', async () => {
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 24 }, () => create(key)));
    expect(responses.filter(result => result.status === 201)).toHaveLength(1);
    expect(responses.filter(result => result.status === 200)).toHaveLength(23);
    expect(new Set(responses.map(result => result.body.id)).size).toBe(1);
    expect(await database.order.count({ where: { customerId: ids.customer, idempotencyKey: key } })).toBe(1);
  });

  test('resolves concurrent conflicting idempotency requests as 201 and 409', async () => {
    const key = randomUUID();
    const results = await Promise.all([
      create(key), create(key, { ...createPayload, delivery_location: { lat: 25, lng: 85 } }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    expect(await database.order.count({ where: { customerId: ids.customer, idempotencyKey: key } })).toBe(1);
  });

  test('retrieves authorized details and denies unrelated actors', async () => {
    const id = await newOrder();
    for (const actor of ['customer', 'restaurant', 'admin'] as const) {
      const { body } = await read(id, actor).expect(200);
      expect(body).toMatchObject({ id, status: 'PLACED', total: 0.5, items: createPayload.items,
        delivery_location: createPayload.delivery_location, created_at: expect.any(String), paid_at: null,
      });
      expect(body).not.toHaveProperty('requestFingerprint');
      expect(body).not.toHaveProperty('idempotencyKey');
    }
    await read(id, 'other').expect(403);
    await read(id, 'rider').expect(403);
    await read(randomUUID(), 'admin').expect(404);
    await read('invalid', 'admin').expect(400);
  });

  test('gates acceptance on payment and schedules READY without assignment', async () => {
    const id = await newOrder();
    await status(id, 'READY', 'restaurant').expect(409);
    await status(id, 'ACCEPTED', 'customer').expect(403);
    await status(id, 'ACCEPTED', 'admin').expect(403);
    await status(id, 'ACCEPTED', 'restaurant').expect(409);
    await status(randomUUID(), 'ACCEPTED', 'restaurant').expect(404);
    await pay(event(id)).expect(200, { received: true });
    checkPaid(await stored(id), 'PLACED', false);
    await status(id, 'ACCEPTED', 'restaurant').expect(200);
    await status(id, 'ACCEPTED', 'restaurant').expect(409);
    await status(id, 'READY', 'restaurant').expect(200);
    const ready = await stored(id);
    expect(ready.assignedRiderId).toBeNull();
    expect(ready.readyAt).toEqual(ready.nextDispatchAt);
    expect(ready.readyAt).toBeInstanceOf(Date);
    await status(id, 'CANCELLED', 'restaurant').expect(409);
  });

  test('enforces cancellation permissions and serializes concurrent state changes', async () => {
    const unpaid = await newOrder();
    await status(unpaid, 'CANCELLED', 'other').expect(403);
    await status(unpaid, 'CANCELLED', 'customer').expect(200);
    expect(await stored(unpaid)).toMatchObject({ refundRequired: false, cancelledAt: expect.any(Date) });

    const id = await newOrder();
    await pay(event(id)).expect(200);
    const results = await Promise.all([
      status(id, 'ACCEPTED', 'restaurant'), status(id, 'ACCEPTED', 'restaurant'),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    await status(id, 'CANCELLED', 'customer').expect(403);
    await status(id, 'CANCELLED', 'restaurant').expect(200);
    checkPaid(await stored(id), 'CANCELLED', true);
  });

  test('requires the assigned rider and releases capacity exactly once under concurrent delivery', async () => {
    const id = await newOrder();
    const now = new Date();
    await database.$transaction([
      database.riderProfile.update({ where: { userId: ids.rider }, data: { assignedCount: 1 } }),
      database.order.update({
        where: { id },
        data: {
          status: 'READY', paymentStatus: 'PAID', paidAt: now, acceptedAt: now, readyAt: now,
          assignedAt: now, assignedRiderId: ids.rider,
        },
      }),
    ]);
    await read(id, 'rider').expect(200);
    await status(id, 'PICKED_UP', 'otherRider').expect(403);
    await status(id, 'PICKED_UP', 'restaurant').expect(403);
    await status(id, 'DELIVERED', 'rider').expect(409);
    await status(id, 'PICKED_UP', 'rider').expect(200);
    await status(id, 'DELIVERED', 'otherRider').expect(403);
    const results = await Promise.all([
      status(id, 'DELIVERED', 'rider'), status(id, 'DELIVERED', 'rider'),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(await stored(id)).toMatchObject({
      status: 'DELIVERED', assignedRiderId: ids.rider, pickedUpAt: expect.any(Date), deliveredAt: expect.any(Date),
    });
    expect(await database.riderProfile.findUnique({ where: { userId: ids.rider } })).toMatchObject({ assignedCount: 0 });
  });

  test('authenticates exact raw bytes and timestamp text and rejects invalid requests without writes', async () => {
    const id = await newOrder();
    const raw = event(id);
    const current = Math.floor(Date.now() / 1000);
    await pay(raw, null).expect(401);
    await pay(raw, 't=bad,v1=xyz').expect(401);
    await pay(raw, signature(raw).replace(/.$/, char => char === 'a' ? 'b' : 'a')).expect(401);
    await pay(raw + ' ', signature(raw)).expect(401);
    await pay(raw, signature(raw, String(current - 301))).expect(401);
    await pay(raw, signature(raw, String(current + 301))).expect(401);
    await pay(event(id, 0.49)).expect(400);
    await pay(raw.replace('"amount":0.5', '"amount":0.500000000000000000001')).expect(400);
    await pay(raw.replace('payment.succeeded', 'payment.failed')).expect(400);
    await pay(event(randomUUID())).expect(404);
    expect(await stored(id)).toMatchObject({ paymentStatus: 'PENDING', status: 'PLACED', paidAt: null });
    expect(await database.paymentEvent.count({ where: { orderId: id } })).toBe(0);

    const formatted = ' \n' + JSON.stringify(JSON.parse(raw), null, 2) + '\n';
    await pay(formatted, signature(formatted, `0${current}`)).expect(200);
    checkPaid(await stored(id), 'PLACED', false);
  });

  test('rejects duplicate IDs across orders and distinct events for an already paid order', async () => {
    const id = await newOrder();
    const otherId = await newOrder();
    const paymentId = randomUUID();
    const original = event(id, 0.5, paymentId);
    await pay(original).expect(200);
    await pay(original).expect(409);
    await pay(event(id)).expect(409);
    await pay(event(otherId, 0.5, paymentId)).expect(409);
    expect(await stored(otherId)).toMatchObject({ paymentStatus: 'PENDING', paidAt: null });
    expect(await database.paymentEvent.count({ where: { orderId: id } })).toBe(1);
  });

  test('resolves concurrent payment attempts on the same order and same event ID across orders', async () => {
    const id = await newOrder();
    const duplicate = event(id);
    const replies = await Promise.all([pay(duplicate), pay(duplicate), pay(event(id))]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409, 409]);
    expect(await database.paymentEvent.count({ where: { orderId: id } })).toBe(1);

    const first = await newOrder();
    const second = await newOrder();
    const eventId = randomUUID();
    const results = await Promise.all([pay(event(first, 0.5, eventId)), pay(event(second, 0.5, eventId))]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const rows = await database.order.findMany({ where: { id: { in: [first, second] } } });
    expect(rows.map(row => row.paymentStatus).sort()).toEqual(['PAID', 'PENDING']);
  });

  test('preserves cancellation and flags refund regardless of payment timing', async () => {
    const first = await newOrder();
    await status(first, 'CANCELLED', 'customer').expect(200);
    await pay(event(first)).expect(200);
    checkPaid(await stored(first), 'CANCELLED', true);

    const second = await newOrder();
    await pay(event(second)).expect(200);
    await status(second, 'CANCELLED', 'customer').expect(200);
    checkPaid(await stored(second), 'CANCELLED', true);

    const third = await newOrder();
    await Promise.all([pay(event(third)).expect(200), status(third, 'CANCELLED', 'customer').expect(200)]);
    checkPaid(await stored(third), 'CANCELLED', true);
    expect(await database.paymentEvent.count({ where: { orderId: third } })).toBe(1);
  });
});
