import { OrderStatus, type PrismaClient } from '@prisma/client';
import type { Config } from '../config';
import { HttpError } from '../http/errors';
import type { LocationStorage } from '../locations/storage';
import { estimateTravelSeconds } from './eta';

type Settings = Pick<Config, 'RIDER_OFFLINE_THRESHOLD_SECONDS' | 'TRACKING_ROAD_MULTIPLIER' | 'TRACKING_AVERAGE_SPEED_KMH'>;
export const activeTrackingStatuses: OrderStatus[] = [OrderStatus.READY, OrderStatus.PICKED_UP];

export function isTerminal(status: OrderStatus) {
  return status === OrderStatus.DELIVERED || status === OrderStatus.CANCELLED;
}

export function createTrackingService(
  database: PrismaClient, locations: LocationStorage, config: Settings, now = Date.now,
) {
  async function authorize(orderId: string, customerId: string) {
    const order = await database.order.findUnique({ where: { id: orderId }, select: { customerId: true } });
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.customerId !== customerId.toLowerCase()) {
      throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
    }
  }

  async function read(orderId: string) {
    return database.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, status: true, paymentStatus: true, assignedRiderId: true, expectedArrivalAt: true,
        createdAt: true, paidAt: true, acceptedAt: true, readyAt: true, assignedAt: true,
        pickedUpAt: true, deliveredAt: true, cancelledAt: true,
        deliveryLat: true, deliveryLng: true,
        restaurant: { select: { lat: true, lng: true } },
      },
    });
  }

  async function build(order: NonNullable<Awaited<ReturnType<typeof read>>>) {
    let location: Awaited<ReturnType<LocationStorage['get']>> = null;
    let locationAvailable = false;
    const riderId = order.assignedRiderId;
    if (riderId && !isTerminal(order.status)) {
      try {
        location = await locations.get(riderId);
        locationAvailable = true;
      } catch {
        // Redis is unavailable. An unknown rider state is distinct from a confirmed offline rider.
      }
    }

    const observedAt = now();
    const online = locationAvailable
      ? location !== null && observedAt - location.lastSeenAt < config.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000
      : null;
    const active = activeTrackingStatuses.includes(order.status);
    const eta = order.status === OrderStatus.DELIVERED ? 0 : active && location && online
      ? estimateTravelSeconds(
        location, order.restaurant, { lat: order.deliveryLat, lng: order.deliveryLng },
        order.status === OrderStatus.PICKED_UP, config.TRACKING_ROAD_MULTIPLIER, config.TRACKING_AVERAGE_SPEED_KMH,
      ) : null;
    const estimated = order.status === OrderStatus.DELIVERED ? order.deliveredAt
      : eta === null ? null : new Date(observedAt + eta * 1000);
    const updatedAt = Math.max(...[
      order.createdAt, order.paidAt, order.acceptedAt, order.readyAt, order.assignedAt, order.pickedUpAt,
      order.deliveredAt, order.cancelledAt,
    ].map(time => time?.getTime() ?? 0), location?.lastSeenAt ?? 0);

    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      dispatch_status: riderId ? 'ASSIGNED' as const : 'UNASSIGNED' as const,
      rider_id: riderId,
      rider_location: location ? {
        lat: location.lat, lng: location.lng, last_seen_at: new Date(location.lastSeenAt).toISOString(),
      } : null,
      rider_online: online,
      eta_seconds: eta,
      estimated_arrival_at: estimated?.toISOString() ?? null,
      expected_arrival_at: order.expectedArrivalAt?.toISOString() ?? null,
      updated_at: new Date(updatedAt).toISOString(),
    };
  }

  async function getSnapshot(orderId: string) {
    const order = await read(orderId);
    if (!order) return null;
    const snapshot = await build(order);
    if (order.expectedArrivalAt || !order.assignedRiderId || !snapshot.estimated_arrival_at
      || !activeTrackingStatuses.includes(order.status)) return snapshot;

    // A single conditional write admits only one baseline for this assignment and phase.
    const expectedArrivalAt = new Date(snapshot.estimated_arrival_at);
    const created = await database.order.updateMany({
      where: {
        id: orderId, status: order.status, assignedRiderId: order.assignedRiderId,
        assignedAt: order.assignedAt, expectedArrivalAt: null,
      },
      data: { expectedArrivalAt },
    });
    if (created.count) return { ...snapshot, expected_arrival_at: snapshot.estimated_arrival_at };

    const current = await read(orderId);
    return current ? build(current) : null;
  }

  return { authorize, getSnapshot };
}

export type TrackingService = ReturnType<typeof createTrackingService>;
export type TrackingSnapshot = NonNullable<Awaited<ReturnType<TrackingService['getSnapshot']>>>;
