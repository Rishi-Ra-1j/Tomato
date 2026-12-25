import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient, Role } from '@prisma/client';
import Redis from 'ioredis';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { createTokens } from '../src/auth/tokens';
import { loadConfig } from '../src/config';
import { apiRoutes } from '../src/http/api';
import { createLocationStorage } from '../src/locations/storage';

const databaseUrl = process.env.TEST_DATABASE_URL;
const integrations = databaseUrl ? describe : describe.skip;

integrations('rider location API and Redis proximity', () => {
  const prefix = `tomato:test:${randomUUID()}`;
  const geo = `${prefix}:riders:geo`;
  const seen = `${prefix}:riders:last-seen`;
  const coordinates = { lat: 25.5941, lng: 85.1376 };
  const moved = { lat: 25.6, lng: 85.14 };
  const rider = randomUUID();
  const missingProfile = randomUUID();
  const secret = randomBytes(32).toString('hex');
  const token = createTokens(secret, 86400);
  let database: PrismaClient;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  let locations: ReturnType<typeof createLocationStorage>;

  beforeAll(async () => {
    if (!new URL(databaseUrl!).searchParams.get('schema')?.startsWith('tomato_test_')) {
      throw new Error('Use a tomato_test_ PostgreSQL schema');
    }
    const config = loadConfig({
      DATABASE_URL: databaseUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? process.env.REDIS_URL,
      JWT_SECRET: secret,
    });
    database = new PrismaClient({ datasourceUrl: config.DATABASE_URL });
    redis = new Redis(config.REDIS_URL, {
      lazyConnect: true, enableOfflineQueue: false, connectTimeout: 1500, commandTimeout: 1500,
      retryStrategy: () => null,
    });
    redis.on('error', () => {});
    await redis.connect();
    await database.$transaction([
      database.user.createMany({
        data: [rider, missingProfile].map(id => ({ id, email: `${id}@locations.test.invalid`, role: Role.RIDER })),
      }),
      database.riderProfile.create({
        data: { userId: rider, capacity: 3, reservedCount: 1, assignedCount: 1 },
      }),
    ]);
    const logger = pino({ level: 'silent' });
    app = createApp({
      logger,
      checks: { postgres: () => database.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      api: apiRoutes(config, database, redis, logger, prefix),
    });
    locations = createLocationStorage(redis, prefix);
  });

  beforeEach(async () => {
    await redis.del(geo, seen);
  });

  afterAll(async () => {
    try {
      if (redis?.status === 'ready') await redis.del(geo, seen);
      if (database) {
        await database.$transaction([
          database.riderProfile.deleteMany({ where: { userId: rider } }),
          database.user.deleteMany({ where: { id: { in: [rider, missingProfile] } } }),
        ]);
      }
    } finally {
      redis?.disconnect();
      await database?.$disconnect();
    }
  });

  function authorization(id = rider, role: Role = Role.RIDER) {
    return `Bearer ${token.issue({ id, role })}`;
  }

  function ping(id: string = rider, auth = authorization(), point: object = coordinates) {
    return request(app).post(`/api/riders/${id}/location`).set('Authorization', auth).send(point);
  }

  test('stores server time and accepted coordinates without changing rider capacity', async () => {
    const date = Date.now();
    const first = await ping().expect(200);
    expect(first.body).toEqual({ ...coordinates, rider_id: rider, last_seen_at: expect.any(String) });
    const timestamp = Date.parse(first.body.last_seen_at);
    expect(timestamp).toBeGreaterThanOrEqual(date);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
    expect(await redis.zscore(seen, rider)).toBe(String(timestamp));

    const second = await ping(rider, authorization(), moved).expect(200);
    expect(second.body).toEqual({ ...moved, rider_id: rider, last_seen_at: expect.any(String) });
    const current = await locations.get(rider);
    expect(current?.lat).toBeCloseTo(moved.lat, 4);
    expect(current?.lng).toBeCloseTo(moved.lng, 4);
    expect(current?.lastSeenAt).toBe(Date.parse(second.body.last_seen_at));
    expect(await database.riderProfile.findUnique({ where: { userId: rider } })).toMatchObject({
      capacity: 3, assignedCount: 1, reservedCount: 1,
    });
  });

  test('requires a valid rider JWT and profile ownership', async () => {
    await request(app).post(`/api/riders/${rider}/location`).send(coordinates).expect(401);
    await ping(rider, 'Bearer invalid').expect(401);
    await ping(rider, authorization(rider, Role.CUSTOMER)).expect(403);
    await ping(randomUUID()).expect(403);
    await ping(missingProfile, authorization(missingProfile)).expect(404);
    await ping('bad-id').expect(400);
    expect(await redis.zcard(seen)).toBe(0);
  });

  test.each([
    { lat: 90, lng: 85.1376 }, { lat: 0, lng: 181 }, { lat: '25.5941', lng: 0 },
    { ...coordinates, last_seen_at: '2024-01-01T00:00:00Z' },
  ])('rejects invalid coordinate input %j', async point => {
    await ping(rider, authorization(), point).expect(400);
    expect(await redis.zcard(seen)).toBe(0);
  });

  test('an ignored HTTP observation reports the stored position and its timestamp', async () => {
    const newer = Date.now() + 60000;
    await locations.write([{ id: rider, ...moved }], newer);
    const { body } = await ping().expect(200);
    const stored = await locations.get(rider);
    expect(body).toEqual({
      rider_id: rider, lat: stored?.lat, lng: stored?.lng, last_seen_at: new Date(newer).toISOString(),
    });
    expect(stored?.lat).toBeCloseTo(moved.lat, 4);
    expect(stored?.lng).toBeCloseTo(moved.lng, 4);
  });

  test('preserves coordinate and freshness pairing and checks the exact freshness boundary', async () => {
    const now = 1800000000000;
    await locations.write([{ id: rider, ...coordinates }], now);
    await locations.write([{ id: rider, ...moved }], now - 1);
    const sample = await locations.get(rider);
    expect(sample?.lat).toBeCloseTo(coordinates.lat, 4);
    expect(sample?.lng).toBeCloseTo(coordinates.lng, 4);
    expect(sample?.lastSeenAt).toBe(now);
    expect(await locations.get('missing')).toBeNull();
    expect(await locations.isOnline(rider, now + 59999)).toBe(true);
    expect(await locations.isOnline(rider, now + 60000)).toBe(false);
    expect(await locations.isOnline('missing', now)).toBe(false);
    const configured = createLocationStorage(redis, prefix, { offlineAfterSeconds: 3 });
    expect(await configured.isOnline(rider, now + 3000)).toBe(false);
  });

  test('searches by radius, filters freshness and breaks distance ties by rider ID', async () => {
    const now = 1800000000000;
    await locations.write([
      { id: 'far', lat: 25.62, lng: coordinates.lng },
      { id: 'tie-z', lat: 25.6, lng: coordinates.lng },
      { id: 'tie-a', lat: 25.6, lng: coordinates.lng },
      { id: 'near', ...coordinates },
      { id: 'outside', lat: 25.70, lng: coordinates.lng },
    ], now - 59999);
    await locations.write([{ id: 'offline', ...coordinates }], now - 60001);
    await locations.write([{ id: 'boundary', ...coordinates }], now - 60000);
    await redis.geoadd(geo, coordinates.lng, coordinates.lat, 'no-score');
    expect(await locations.get('no-score')).toBeNull();

    const candidates = await locations.findNearbyOnline(coordinates, undefined, now);
    expect(candidates.map(candidate => candidate.id)).toEqual(['near', 'tie-a', 'tie-z', 'far']);
    const distances = candidates.map(candidate => candidate.distanceKm);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
    expect(distances[1]).toBe(distances[2]);
    expect(await locations.findNearbyOnline(coordinates, 0.01, now)).toEqual([candidates[0]]);
    const configured = createLocationStorage(redis, prefix, { searchRadiusKm: 0.01 });
    expect(await configured.findNearbyOnline(coordinates, undefined, now)).toEqual([candidates[0]]);
    expect(await locations.findNearbyOnline({ lat: 0, lng: 0 }, undefined, now)).toEqual([]);
  });

  test('distinguishes Redis errors from empty search results and returns 503 on failed ingestion', async () => {
    await redis.set(geo, 'wrong Redis type');
    await expect(locations.findNearbyOnline(coordinates)).rejects.toThrow(/WRONGTYPE/);
    await expect(locations.isOnline(rider)).rejects.toThrow(/WRONGTYPE/);
    await ping().expect(503);
    expect(await redis.zcard(seen)).toBe(0);
    expect(await database.riderProfile.findUnique({ where: { userId: rider } })).toMatchObject({
      capacity: 3, assignedCount: 1, reservedCount: 1,
    });
  });
});
