import { createHmac, timingSafeEqual } from 'node:crypto';
import { OrderStatus, PaymentStatus, Prisma, type PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/errors';
import type { RawBodyRequest } from '../http/raw-json';
import { validate } from '../http/validation';
import { lockOrder } from '../orders/locking';
import { money, readMoneyPayload } from '../orders/money';
import type { TrackingNotifications } from '../tracking/runtime';

const paymentSchema = z.object({
  id: z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().uuid().transform(value => value.toLowerCase()),
    amount: money,
  }).strict(),
}).strict();

function verifySignature(header: string | undefined, raw: Buffer | undefined, secret: string, tolerance: number) {
  const match = /^t=([0-9]{1,16}),v1=([0-9a-fA-F]{64})$/.exec(header ?? '');
  const timestamp = Number(match?.[1]);
  const now = Math.floor(Date.now() / 1000);
  if (!match || !raw || !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > tolerance) {
    throw new HttpError(401, 'INVALID_SIGNATURE', 'Invalid payment signature');
  }

  const received = Buffer.from(match[2]!, 'hex');
  const expected = createHmac('sha256', secret).update(`${match[1]}.`).update(raw).digest();
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new HttpError(401, 'INVALID_SIGNATURE', 'Invalid payment signature');
  }
}

function duplicatePayment() {
  return new HttpError(409, 'PAYMENT_CONFLICT', 'Payment event already received or order already paid');
}

export async function processSignedPayment(
  database: PrismaClient, secret: string | undefined, tolerance: number,
  raw: Buffer | undefined, signature: string | undefined,
  tracking?: Pick<TrackingNotifications, 'status'>,
) {
  if (!secret) throw new HttpError(503, 'PAYMENT_UNAVAILABLE', 'Payment webhook is unavailable');
  verifySignature(signature, raw, secret, tolerance);
  const event = validate(paymentSchema, readMoneyPayload(raw, 'amount'));
  const amount = new Prisma.Decimal(event.data.amount);

  try {
    await database.$transaction(async transaction => {
      const seen = await transaction.paymentEvent.findUnique({
        where: { id: event.id }, select: { id: true },
      });
      if (seen) throw duplicatePayment();

      const order = await lockOrder(transaction, event.data.order_id);
      if (order.paymentStatus === PaymentStatus.PAID) throw duplicatePayment();
      if (!order.total.eq(amount)) {
        throw new HttpError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match order total');
      }
      await transaction.paymentEvent.create({ data: { id: event.id, orderId: order.id, amount } });
      await transaction.order.update({
        where: { id: order.id },
        data: {
          paymentStatus: PaymentStatus.PAID,
          paidAt: new Date(),
          refundRequired: order.status === OrderStatus.CANCELLED,
        },
      });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw duplicatePayment();
    }
    throw error;
  }

  await tracking?.status(event.data.order_id);
}

export function paymentRoutes(
  database: PrismaClient, secret: string | undefined, tolerance: number,
  tracking?: Pick<TrackingNotifications, 'status'>,
) {
  const router = Router();
  router.post('/webhook', async (request, response) => {
    await processSignedPayment(database, secret, tolerance, (request as RawBodyRequest).rawBody,
      request.get('X-Signature'), tracking);
    response.json({ received: true });
  });
  return router;
}
