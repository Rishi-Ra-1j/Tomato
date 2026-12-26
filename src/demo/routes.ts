import { randomUUID, createHmac } from 'node:crypto';
import { Role, type PrismaClient } from '@prisma/client';
import { json, Router, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { requireRole, type Actor } from '../auth/tokens';
import type { Config } from '../config';
import { provisionActors } from '../eval/routes';
import { HttpError } from '../http/errors';
import { validate } from '../http/validation';
import type { LocationStorage } from '../locations/storage';
import { processSignedPayment } from '../payments/routes';
import type { TrackingNotifications } from '../tracking/runtime';
import { demoDomainSuffix, demoSessionSeconds } from './scope';

export { demoSessionSeconds } from './scope';
const center = { lat: 25.5941, lng: 85.1376 };
const hourlyStarts = 12;
type Session = { expires: number; customer: string; restaurant: string; orders: number; payments: number; questions: number };
type Dependencies = {
  database: PrismaClient; locations: LocationStorage; logger: Logger; authenticate: RequestHandler;
  config: Config; tracking?: TrackingNotifications; issue: (actor: Actor) => string;
};

function limit() {
  throw new HttpError(429, 'DEMO_LIMIT', 'Demo limit reached. Try again later.');
}
function forbidden() {
  return new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
}

export function createDemo() {
  const actors = new Map<string, Session>();
  let windowStart = Date.now();
  let starts = 0;

  function session(id: string) {
    const value = actors.get(id);
    if (value && value.expires > Date.now()) return value;
    actors.delete(id);
  }
  function customer(id: string) {
    const value = session(id);
    if (!value || value.customer !== id) throw forbidden();
    return value;
  }

  return {
    active: (id: string) => Boolean(session(id)),
    allowOrder(id: string, restaurantId: string) {
      const value = customer(id);
      if (value.restaurant !== restaurantId) throw forbidden();
      if (value.orders >= 6) limit();
      value.orders++;
    },
    allowSupport(id: string) {
      const value = customer(id);
      if (value.questions >= 6) limit();
      value.questions++;
    },
    routes({ database, locations, logger, authenticate, config, tracking, issue }: Dependencies) {
      const router = Router();
      const parse = json({ limit: '1kb', inflate: false });
      router.post('/sessions', parse, async (_request, response) => {
        if (!config.PAYMENT_WEBHOOK_SECRET) {
          throw new HttpError(503, 'DEMO_UNAVAILABLE', 'Demo payment is unavailable');
        }
        const now = Date.now();
        for (const id of actors.keys()) session(id);
        if (now - windowStart >= 3600000) {
          windowStart = now;
          starts = 0;
        }
        if (starts >= hourlyStarts) limit();
        starts++;
        const provisioned = await provisionActors({ database, locations, logger, issue }, {
          riders: 2, restaurants: 1, customers: 1, near: center, rider_capacity: 2,
        }, randomUUID() + demoDomainSuffix);
        const [owner] = provisioned.customers;
        const [restaurant] = provisioned.restaurants;
        if (!owner || !restaurant) throw new Error('Demo actor provisioning incomplete');
        const value = { expires: now + demoSessionSeconds * 1000, customer: owner.id,
          restaurant: restaurant.id, orders: 0, payments: 0, questions: 0 };
        for (const { id } of [owner, restaurant, ...provisioned.riders]) actors.set(id, value);
        const profile = await database.restaurantProfile.findUniqueOrThrow({ where: { userId: restaurant.id } });
        response.set('Cache-Control', 'no-store').status(201).json({
          customer: owner, restaurant, riders: provisioned.riders,
          restaurant_location: { lat: profile.lat, lng: profile.lng },
          offline_after_seconds: config.RIDER_OFFLINE_THRESHOLD_SECONDS,
          expires_at: new Date(value.expires).toISOString(),
        });
      });

      router.post('/orders/:id/pay', authenticate, requireRole(Role.CUSTOMER), parse, async (request, response) => {
        if (!request.actor!.demo) throw forbidden();
        const value = customer(request.actor!.id);
        if (value.payments >= 8) limit();
        value.payments++;
        const id = validate(z.string().uuid().transform(input => input.toLowerCase()), request.params.id);
        const order = await database.order.findFirst({
          where: { id, customerId: value.customer, restaurantId: value.restaurant, status: 'PLACED' },
          select: { total: true },
        });
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Payable order not found');
        const secret = config.PAYMENT_WEBHOOK_SECRET;
        if (!secret) throw new HttpError(503, 'DEMO_UNAVAILABLE', 'Demo payment is unavailable');
        const raw = Buffer.from(JSON.stringify({
          id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: order.total.toNumber() },
        }));
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest('hex');
        await processSignedPayment(database, secret, config.PAYMENT_SIGNATURE_TOLERANCE_SECONDS,
          raw, 't=' + timestamp + ',v1=' + signature, tracking);
        response.json({ received: true });
      });
      return router;
    },
  };
}
