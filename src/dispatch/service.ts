import { OfferStatus, OrderStatus, PaymentStatus, type DispatchOffer, type Order, type Prisma, type PrismaClient } from '@prisma/client';
import type { Config } from '../config';
import { demoDomain, demoDomainSuffix, demoSessionSeconds } from '../demo/scope';
import { HttpError } from '../http/errors';
import type { LocationStorage } from '../locations/storage';
import { lockOrder } from '../orders/locking';
import type { TrackingNotifications } from '../tracking/runtime';
import { databaseClock, lockOffer, lockRider } from './locking';

type Settings = Pick<Config, 'DISPATCH_OFFER_DURATION_MS' | 'DISPATCH_RETRY_DELAY_MS'>;
type Deferred = { kind: 'early'; delayMs: number };
type DispatchResult = Deferred | { kind: 'idle' } | { kind: 'offered'; offer: DispatchOffer }
  | { kind: 'retry'; at: Date };
type ExpireResult = Deferred | { kind: 'idle' } | { kind: 'redispatch'; orderId: string; at: Date };

const idle = { kind: 'idle' } as const;
const skipped = { kind: 'skipped' } as const;

function dispatchable(order: Order) {
  return order.status === OrderStatus.READY && order.paymentStatus === PaymentStatus.PAID && !order.assignedRiderId;
}

async function dispatchGate(transaction: Prisma.TransactionClient, order: Order) {
  if (!dispatchable(order)) return idle;
  const pending = await transaction.dispatchOffer.findFirst({
    where: { orderId: order.id, status: OfferStatus.PENDING }, select: { id: true },
  });
  if (pending) return idle;
  if (order.nextDispatchAt) {
    const delayMs = order.nextDispatchAt.getTime() - (await databaseClock(transaction)).getTime();
    if (delayMs > 0) return { kind: 'early', delayMs } as const;
  }
  return { kind: 'due' } as const;
}

function notFound() {
  return new HttpError(404, 'OFFER_NOT_FOUND', 'Offer not found');
}

function conflict() {
  return new HttpError(409, 'OFFER_CONFLICT', 'Offer is no longer available');
}

function accepted(offer: DispatchOffer) {
  return { offer_id: offer.id, order_id: offer.orderId, rider_id: offer.riderId, status: OfferStatus.ACCEPTED };
}

export function createDispatchService(
  database: PrismaClient, locations: LocationStorage, config: Settings, tracking?: TrackingNotifications,
) {
  async function lockedOffer(transaction: Prisma.TransactionClient, reference: DispatchOffer) {
    const order = await lockOrder(transaction, reference.orderId);
    const rider = await lockRider(transaction, reference.riderId);
    const offer = await lockOffer(transaction, reference.id);
    if (!offer || offer.riderId !== reference.riderId || offer.orderId !== reference.orderId) throw notFound();
    if (!rider) throw new Error('Offer references a missing rider');
    return { order, rider, offer };
  }

  return {
    async dispatch(orderId: string): Promise<DispatchResult> {
      const snapshot = await database.order.findUnique({
        where: { id: orderId }, include: { restaurant: { select: { lat: true, lng: true } }, customer: { select: { email: true, createdAt: true } } },
      });
      if (!snapshot) return idle;
      const domain = demoDomain(snapshot.customer.email);
      if (domain && Date.now() - snapshot.customer.createdAt.getTime() >= demoSessionSeconds * 1000) return idle;
      const gate = await dispatchGate(database, snapshot);
      if (gate.kind !== 'due') return gate;

      const candidates = await locations.findNearbyOnline(snapshot.restaurant);
      const eligible = candidates.length ? await database.riderProfile.findMany({
        where: { userId: { in: candidates.map(candidate => candidate.id) }, user: { email: domain
          ? { endsWith: '@' + domain } : { not: { endsWith: demoDomainSuffix } } } },
        select: { userId: true },
      }) : [];
      const eligibleIds = new Set(eligible.map(rider => rider.userId));
      for (const candidate of candidates) {
        if (!eligibleIds.has(candidate.id)) continue;
        // Freshness is observed outside PostgreSQL, immediately before attempting the reservation.
        if (!await locations.isOnline(candidate.id)) continue;
        const result = await database.$transaction(async transaction => {
          const order = await lockOrder(transaction, orderId);
          const current = await dispatchGate(transaction, order);
          if (current.kind !== 'due') return current;

          const rider = await lockRider(transaction, candidate.id);
          if (!rider || rider.assignedCount + rider.reservedCount >= rider.capacity) return skipped;
          const attempted = await transaction.dispatchOffer.findUnique({
            where: {
              orderId_dispatchCycle_riderId: { orderId, dispatchCycle: order.dispatchCycle, riderId: candidate.id },
            },
            select: { id: true },
          });
          if (attempted) return skipped;

          const now = await databaseClock(transaction);
          const offer = await transaction.dispatchOffer.create({
            data: {
              orderId, riderId: rider.userId, dispatchCycle: order.dispatchCycle,
              createdAt: now, expiresAt: new Date(now.getTime() + config.DISPATCH_OFFER_DURATION_MS),
            },
          });
          await transaction.riderProfile.update({
            where: { userId: rider.userId }, data: { reservedCount: { increment: 1 } },
          });
          await transaction.order.update({ where: { id: orderId }, data: { nextDispatchAt: null } });
          return { kind: 'offered', offer } as const;
        });
        if (result.kind !== 'skipped') return result;
      }

      return database.$transaction(async transaction => {
        const order = await lockOrder(transaction, orderId);
        const current = await dispatchGate(transaction, order);
        if (current.kind !== 'due') return current;
        const now = await databaseClock(transaction);
        const at = new Date(now.getTime() + config.DISPATCH_RETRY_DELAY_MS);
        await transaction.order.update({
          where: { id: orderId }, data: { nextDispatchAt: at, dispatchCycle: { increment: 1 } },
        });
        return { kind: 'retry', at };
      });
    },

    list(riderId: string) {
      return database.$queryRaw<{ offer_id: string; order_id: string }[]>`
        SELECT id AS offer_id, "orderId" AS order_id FROM "DispatchOffer"
        WHERE "riderId" = ${riderId}::uuid AND status = 'PENDING' AND "expiresAt" > clock_timestamp()
        ORDER BY "expiresAt", id
      `;
    },

    async accept(offerId: string, riderId: string) {
      const reference = await database.dispatchOffer.findUnique({
        where: { id: offerId }, include: { order: { select: { assignedRiderId: true } } },
      });
      if (!reference) throw notFound();
      if (reference.riderId !== riderId) throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
      if (reference.status === OfferStatus.ACCEPTED && reference.order.assignedRiderId === riderId) {
        return accepted(reference);
      }
      if (reference.status !== OfferStatus.PENDING) throw conflict();

      let freshness: 'online' | 'offline' | 'unavailable';
      try {
        freshness = await locations.isOnline(riderId) ? 'online' : 'offline';
      } catch {
        freshness = 'unavailable';
      }

      const result = await database.$transaction(async transaction => {
        const { order, rider, offer } = await lockedOffer(transaction, reference);
        if (offer.status === OfferStatus.ACCEPTED && order.assignedRiderId === riderId) {
          return { response: accepted(offer), assigned: false };
        }
        if (offer.status !== OfferStatus.PENDING || !dispatchable(order)) throw conflict();
        const now = await databaseClock(transaction);
        if (now >= offer.expiresAt) throw conflict();
        if (freshness === 'unavailable') {
          throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'Rider location storage is unavailable');
        }
        if (freshness === 'offline') throw new HttpError(409, 'RIDER_OFFLINE', 'Rider is offline');
        if (rider.reservedCount < 1) throw new Error('Pending offer has no capacity reservation');

        await transaction.riderProfile.update({
          where: { userId: riderId }, data: { reservedCount: { decrement: 1 }, assignedCount: { increment: 1 } },
        });
        await transaction.dispatchOffer.update({
          where: { id: offer.id }, data: { status: OfferStatus.ACCEPTED, resolvedAt: now },
        });
        await transaction.order.update({
          where: { id: order.id }, data: { assignedRiderId: riderId, assignedAt: now, nextDispatchAt: null },
        });
        return { response: accepted(offer), assigned: true };
      });
      if (result.assigned) await tracking?.assignment(result.response.order_id);
      return result.response;
    },

    async expire(offerId: string): Promise<ExpireResult> {
      const reference = await database.dispatchOffer.findUnique({ where: { id: offerId } });
      if (!reference) return idle;

      return database.$transaction(async transaction => {
        const { order, rider, offer } = await lockedOffer(transaction, reference);
        if (offer.status !== OfferStatus.PENDING) return idle;
        const now = await databaseClock(transaction);
        if (now < offer.expiresAt) return { kind: 'early', delayMs: offer.expiresAt.getTime() - now.getTime() };
        if (rider.reservedCount < 1) throw new Error('Pending offer has no capacity reservation');

        await transaction.dispatchOffer.update({
          where: { id: offer.id }, data: { status: OfferStatus.EXPIRED, resolvedAt: now },
        });
        await transaction.riderProfile.update({
          where: { userId: rider.userId }, data: { reservedCount: { decrement: 1 } },
        });
        if (!dispatchable(order)) return idle;
        await transaction.order.update({ where: { id: order.id }, data: { nextDispatchAt: now } });
        return { kind: 'redispatch', orderId: order.id, at: now };
      });
    },
  };
}

export type DispatchService = ReturnType<typeof createDispatchService>;
