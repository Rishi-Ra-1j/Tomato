import { createHash } from 'node:crypto';
import { OrderStatus, PaymentStatus, Prisma, Role, type Order, type PrismaClient } from '@prisma/client';
import { json, Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireRole, type Actor } from '../auth/tokens';
import { databaseClock } from '../dispatch/locking';
import type { ScheduleDispatch } from '../dispatch/queue';
import type { Logger } from 'pino';
import { HttpError } from '../http/errors';
import { rawJson, type RawBodyRequest } from '../http/raw-json';
import { validate } from '../http/validation';
import { coordinatesSchema } from '../locations/storage';
import { lockOrder } from './locking';
import { maximumMoney, money, readMoneyPayload } from './money';
import { serializeOrder } from './serializer';
import type { TrackingNotifications } from '../tracking/runtime';

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const idempotencyKey = z.string().min(1).max(128).regex(/^[!-+\x2d-~]+$/);
const maxOrderItems = 50;
const createSchema = z.object({
  restaurant_id: uuid,
  items: z.array(z.object({
    name: z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/),
    quantity: z.number().int().min(1).max(1000),
    price: money,
  }).strict()).min(1).max(maxOrderItems),
  delivery_location: coordinatesSchema,
}).strict();
const statusSchema = z.object({ status: z.nativeEnum(OrderStatus) }).strict();

function ownership(order: Order, actor: Actor) {
  return {
    customer: actor.role === Role.CUSTOMER && order.customerId === actor.id,
    restaurant: actor.role === Role.RESTAURANT && order.restaurantId === actor.id,
    rider: actor.role === Role.RIDER && order.assignedRiderId === actor.id,
  };
}

function forbidden(): never {
  throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
}

const transitions: Partial<Record<OrderStatus, Partial<Record<OrderStatus, (keyof ReturnType<typeof ownership>)[]>>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'] },
  PICKED_UP: { DELIVERED: ['rider'] },
};

export function orderRoutes(
  database: PrismaClient, authenticate: RequestHandler, logger: Logger,
  scheduleDispatch?: ScheduleDispatch, tracking?: TrackingNotifications,
  allowDemoOrder?: (customerId: string, restaurantId: string) => void,
) {
  const router = Router();
  router.use(authenticate);

  router.post('/', requireRole(Role.CUSTOMER), rawJson, async (request, response) => {
    const customerId = request.actor!.id;
    const key = validate(idempotencyKey, request.get('Idempotency-Key'));
    const input = readMoneyPayload((request as RawBodyRequest).rawBody, 'price');
    // Zod 3 visits every array item even when the array exceeds .max().
    if (input && typeof input === 'object' && 'items' in input &&
        Array.isArray(input.items) && input.items.length > maxOrderItems) {
      throw new HttpError(400, 'INVALID_INPUT', 'Request validation failed');
    }
    const payload = validate(createSchema, input);
    const total = payload.items.reduce(
      (sum, item) => sum.plus(new Prisma.Decimal(item.price).times(item.quantity)),
      new Prisma.Decimal(0),
    );
    if (total.lte(0) || total.gt(maximumMoney)) {
      throw new HttpError(400, 'INVALID_TOTAL', 'Order total is outside the supported range');
    }
    if (request.actor!.demo) allowDemoOrder?.(customerId, payload.restaurant_id);
    const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');

    try {
      const order = await database.order.create({
        data: {
          customerId,
          restaurantId: payload.restaurant_id,
          items: payload.items,
          deliveryLat: payload.delivery_location.lat,
          deliveryLng: payload.delivery_location.lng,
          total,
          idempotencyKey: key,
          requestFingerprint: fingerprint,
        },
      });
      response.status(201).json(serializeOrder(order));
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
      if (error.code === 'P2002') {
        const existing = await database.order.findUnique({
          where: { customerId_idempotencyKey: { customerId, idempotencyKey: key } },
        });
        if (!existing) throw error;
        if (existing.requestFingerprint !== fingerprint) {
          throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key already used with a different request');
        }
        response.json(serializeOrder(existing));
        return;
      }
      if (error.code === 'P2003' && String(error.meta?.constraint ?? error.meta?.field_name).includes('restaurantId')) {
        throw new HttpError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }
      throw error;
    }
  });

  router.get('/:id', async (request, response) => {
    const id = validate(uuid, request.params.id);
    const order = await database.order.findUnique({ where: { id } });
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const actor = request.actor!;
    if (actor.role !== Role.ADMIN && !Object.values(ownership(order, actor)).some(Boolean)) forbidden();

    response.json(serializeOrder(order, true));
  });

  router.post('/:id/status', json({ limit: '100kb' }), async (request, response) => {
    const id = validate(uuid, request.params.id);
    const { status } = validate(statusSchema, request.body);
    const actor = request.actor!;
    const updated = await database.$transaction(async transaction => {
      const order = await lockOrder(transaction, id);
      const owner = ownership(order, actor);
      if (!Object.values(owner).some(Boolean)) forbidden();

      const allowed = transitions[order.status]?.[status];
      if (!allowed) throw new HttpError(409, 'INVALID_TRANSITION', 'Illegal order status transition');
      if (!allowed.some(role => owner[role])) forbidden();

      const time = new Date();
      const data: Prisma.OrderUpdateInput = { status };
      switch (status) {
        case OrderStatus.ACCEPTED:
          if (order.paymentStatus !== PaymentStatus.PAID) {
            throw new HttpError(409, 'PAYMENT_REQUIRED', 'Order payment is required');
          }
          data.acceptedAt = time;
          break;
        case OrderStatus.READY:
          data.readyAt = await databaseClock(transaction);
          data.nextDispatchAt = data.readyAt;
          break;
        case OrderStatus.PICKED_UP:
          data.pickedUpAt = time;
          break;
        case OrderStatus.CANCELLED:
          data.cancelledAt = time;
          data.refundRequired = order.paymentStatus === PaymentStatus.PAID;
          break;
        case OrderStatus.DELIVERED: {
          const released = await transaction.riderProfile.updateMany({
            where: { userId: actor.id, assignedCount: { gt: 0 } },
            data: { assignedCount: { decrement: 1 } },
          });
          if (released.count !== 1) throw new HttpError(409, 'CAPACITY_INCONSISTENT', 'Assigned capacity could not be released');
          data.deliveredAt = time;
          break;
        }
      }
      return transaction.order.update({ where: { id }, data });
    });

    if (status === OrderStatus.READY && updated.nextDispatchAt && scheduleDispatch) {
      try {
        await scheduleDispatch(updated.id, updated.nextDispatchAt);
      } catch {
        logger.warn({ orderId: updated.id }, 'READY order enqueue failed; reconciliation will retry');
      }
    }
    await tracking?.status(updated.id);
    response.json(serializeOrder(updated, true));
  });

  return router;
}
