import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient, Role } from '@prisma/client';
import express from 'express';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { hashPassword } from '../src/auth/passwords';
import { createTokens, requireRole } from '../src/auth/tokens';
import { loadConfig } from '../src/config';
import { apiRoutes } from '../src/http/api';
import { errorHandler } from '../src/http/errors';

const secret = randomBytes(32).toString('hex');
const tokens = createTokens(secret, 86400);
const logger = pino({ level: 'silent' });

describe('JWT middleware', () => {
  const app = express();
  app.get('/', tokens.authenticate, requireRole(Role.ADMIN), (req, res) => res.json(req.actor));
  app.use(errorHandler(logger));
  const id = randomUUID();
  const now = Math.floor(Date.now() / 1000);

  test.each([
    ['missing', undefined],
    ['malformed', 'Bearer nope'],
    ['wrong signature', `Bearer ${createTokens(randomBytes(32).toString('hex'), 30).issue({ id, role: Role.ADMIN })}`],
    ['expired', `Bearer ${jwt.sign({ sub: id, role: Role.ADMIN, iat: now - 60, exp: now - 1 }, secret)}`],
    ['wrong algorithm', `Bearer ${jwt.sign({ sub: id, role: Role.ADMIN }, secret, { algorithm: 'HS384', expiresIn: 30 })}`],
    ['invalid role', `Bearer ${jwt.sign({ sub: id, role: 'OWNER' }, secret, { expiresIn: 30 })}`],
    ['missing expiration', `Bearer ${jwt.sign({ sub: id, role: Role.ADMIN }, secret)}`],
  ])('rejects %s tokens', async (_name, authorization) => {
    const result = request(app).get('/');
    if (authorization) result.set('Authorization', authorization);
    await result.expect(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication failed' } });
  });

  test('allows an admin and rejects an authenticated customer', async () => {
    await request(app).get('/').set('Authorization', `Bearer ${tokens.issue({ id, role: Role.ADMIN })}`)
      .expect(200, { id, role: Role.ADMIN });
    await request(app).get('/').set('Authorization', `Bearer ${tokens.issue({ id, role: Role.CUSTOMER })}`)
      .expect(403, { error: { code: 'FORBIDDEN', message: 'Operation is forbidden' } });
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('M1 PostgreSQL and Redis integration', () => {
  const prefix = `tomato:test:${randomUUID()}`;
  const geo = `${prefix}:riders:geo`;
  const seen = `${prefix}:riders:last-seen`;
  const ids = new Set<string>();
  const databaseSchema = databaseUrl ? new URL(databaseUrl).searchParams.get('schema') : null;
  let database: PrismaClient;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  const customerId = randomUUID();
  const customerEmail = `${customerId}@test.invalid`;
  const password = randomBytes(16).toString('hex');
  const payload = {
    riders: 1, restaurants: 1, customers: 1,
    near: { lat: 25.5941, lng: 85.1376 }, rider_capacity: 2,
  };

  function build(enabled: boolean) {
    const config = loadConfig({
      JWT_SECRET: secret,
      DATABASE_URL: databaseUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL,
      EVAL_ACTORS_ENABLED: String(enabled),
    });
    return createApp({
      logger,
      checks: { postgres: () => database.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      api: apiRoutes(config, database, redis, logger, prefix),
    });
  }

  beforeAll(async () => {
    if (!databaseSchema?.startsWith('tomato_test_')) throw new Error('Use a tomato_test_ PostgreSQL schema');
    database = new PrismaClient({ datasourceUrl: databaseUrl });
    redis = new Redis(process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      lazyConnect: true, enableOfflineQueue: false, connectTimeout: 1500, commandTimeout: 1500, retryStrategy: () => null,
    });
    redis.on('error', () => {});
    await redis.connect();
    await database.user.create({
      data: { id: customerId, email: customerEmail, role: Role.CUSTOMER, passwordHash: await hashPassword(password) },
    });
    ids.add(customerId);
    app = build(true);
  });

  afterAll(async () => {
    try {
      if (redis?.status === 'ready') await redis.del(geo, seen);
      const actorIds = [...ids];
      if (actorIds.length) {
        await database.$transaction([
          database.riderProfile.deleteMany({ where: { userId: { in: actorIds } } }),
          database.restaurantProfile.deleteMany({ where: { userId: { in: actorIds } } }),
          database.user.deleteMany({ where: { id: { in: actorIds } } }),
        ]);
      }
    } finally {
      redis?.disconnect();
      await database?.$disconnect();
    }
  });

  type EvalActor = { id: string; token: string };
  type EvalResponse = { riders: (EvalActor & { capacity: number })[]; restaurants: EvalActor[]; customers: EvalActor[] };

  async function provision(input = payload): Promise<EvalResponse> {
    const { body } = await request(app).post('/api/eval/actors').send(input).expect(201);
    for (const actor of [...body.riders, ...body.restaurants, ...body.customers]) ids.add(actor.id);
    return body;
  }

  test('logs in using normalized email and returns only token and actor', async () => {
    const { body } = await request(app).post('/api/auth/login')
      .send({ email: ` ${customerEmail.toUpperCase()} `, password }).expect(200);
    expect(body).toEqual({ token: expect.any(String), user: { id: customerId, role: Role.CUSTOMER } });
    expect(jwt.verify(body.token, secret)).toMatchObject({ sub: customerId, role: Role.CUSTOMER });
  });

  test('rejects incorrect passwords, unknown users and passwordless evaluator accounts uniformly', async () => {
    const { customers } = await provision({ ...payload, riders: 0, restaurants: 0 });
    for (const [email, supplied] of [
      [customerEmail, 'incorrect'], ['unknown@test.invalid', password],
      [`${customers[0]!.id}@eval.invalid`, password],
    ]) {
      await request(app).post('/api/auth/login').send({ email, password: supplied }).expect(401, {
        error: { code: 'UNAUTHORIZED', message: 'Authentication failed' },
      });
    }
  });

  test('returns 404 when evaluator provisioning is disabled', async () => {
    const disabled = build(false);
    await request(disabled).post('/api/eval/actors').send(payload).expect(404);
    await request(disabled).post('/api/eval/actors').type('json').send('{').expect(404);
  });

  test('provisions exact contracts, distinct UUIDs, valid role claims and fresh locations', async () => {
    const first = await provision();
    const second = await provision();
    expect(first).toEqual({
      riders: [{ id: expect.any(String), token: expect.any(String), capacity: 2 }],
      restaurants: [{ id: expect.any(String), token: expect.any(String) }],
      customers: [{ id: expect.any(String), token: expect.any(String) }],
    });
    expect(second).toEqual({
      riders: [{ id: expect.any(String), token: expect.any(String), capacity: 2 }],
      restaurants: [{ id: expect.any(String), token: expect.any(String) }],
      customers: [{ id: expect.any(String), token: expect.any(String) }],
    });
    expect(new Set([...Object.values(first).flat(), ...Object.values(second).flat()].map(actor => actor.id)).size).toBe(6);
    for (const [group, role] of [['riders', Role.RIDER], ['restaurants', Role.RESTAURANT], ['customers', Role.CUSTOMER]] as const) {
      const { id, token } = first[group][0]!;
      const claims = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      expect(claims).toMatchObject({ sub: id, role });
      expect(claims.exp! - claims.iat!).toBe(86400);
      expect(await database.user.findUnique({ where: { id } })).toMatchObject({ role, passwordHash: null });
    }
    const riderId = first.riders[0]!.id;
    expect(await database.riderProfile.findUnique({ where: { userId: riderId } }))
      .toMatchObject({ capacity: 2, assignedCount: 0, reservedCount: 0 });
    const restaurant = await database.restaurantProfile.findUniqueOrThrow({ where: { userId: first.restaurants[0]!.id } });
    expect(Math.abs(restaurant.lat - payload.near.lat)).toBeLessThan(0.003);
    expect(Math.abs(restaurant.lng - payload.near.lng)).toBeLessThan(0.003);
    const [point] = await redis.geopos(geo, riderId);
    expect(point).not.toBeNull();
    expect(Math.abs(Number(point?.[1]) - payload.near.lat)).toBeLessThan(0.003);
    expect(Math.abs(Number(point?.[0]) - payload.near.lng)).toBeLessThan(0.003);
    const lastSeen = Number(await redis.zscore(seen, riderId));
    expect(Date.now() - lastSeen).toBeGreaterThanOrEqual(0);
    expect(Date.now() - lastSeen).toBeLessThan(60000);
  });

  test.each([
    { riders: -1 }, { restaurants: 0.5 }, { customers: 1001 },
    { riders: 0, restaurants: 0, customers: 0 }, { riders: 1000, customers: 1 },
    { rider_capacity: 0 }, { rider_capacity: 21 },
    { near: { lat: 90, lng: 20 } }, { near: { lat: 10, lng: 181 } },
  ])('rejects out-of-range provisioning input %j', async invalid => {
    await request(app).post('/api/eval/actors').send({ ...payload, ...invalid }).expect(400);
  });

  test('supports the evaluator rider workload in a single bulk request', async () => {
    const result = await provision({ ...payload, riders: 100, restaurants: 10, customers: 50 });
    expect(result.riders).toHaveLength(100);
    expect(result.restaurants).toHaveLength(10);
    expect(result.customers).toHaveLength(50);
    const scores = await redis.zmscore(seen, ...result.riders.map(rider => rider.id));
    expect(scores.every(score => score !== null)).toBe(true);
  });

  test('returns 503 on real Redis write failure and removes newly inserted actors', async () => {
    const before = await database.user.count();
    const beforeRiders = await database.riderProfile.count();
    const beforeRestaurants = await database.restaurantProfile.count();
    const brokenPrefix = `${prefix}:broken`;
    const brokenSeen = `${brokenPrefix}:riders:last-seen`;
    const config = loadConfig({
      DATABASE_URL: databaseUrl, JWT_SECRET: secret, EVAL_ACTORS_ENABLED: 'true',
      REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL,
    });
    const brokenApp = createApp({
      logger, checks: { postgres: async () => {}, redis: async () => {} },
      api: apiRoutes(config, database, redis, logger, brokenPrefix),
    });
    await redis.set(brokenSeen, 'wrong Redis type');
    try {
      await request(brokenApp).post('/api/eval/actors').send(payload).expect(503);
      expect(await database.user.count()).toBe(before);
      expect(await database.riderProfile.count()).toBe(beforeRiders);
      expect(await database.restaurantProfile.count()).toBe(beforeRestaurants);
      expect(await redis.exists(`${brokenPrefix}:riders:geo`)).toBe(0);
      expect(await redis.get(brokenSeen)).toBe('wrong Redis type');
    } finally {
      await redis.del(brokenSeen);
    }
  });
});
