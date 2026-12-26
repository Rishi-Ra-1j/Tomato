import { OrderStatus, type PrismaClient } from '@prisma/client';
import type { Config } from '../config';
import { HttpError } from '../http/errors';
import { activeTrackingStatuses, type TrackingService } from '../tracking/service';
import { createDelayClassifier } from './delay';

export function createSupportEvidence(database: PrismaClient, tracking: TrackingService, config: Config) {
  const classify = createDelayClassifier(config);

  return {
    async read(orderId: string, customerId?: string) {
      const order = await database.order.findUnique({
        where: { id: orderId },
        select: {
          customerId: true, status: true, paymentStatus: true, assignedRiderId: true,
          createdAt: true, paidAt: true, acceptedAt: true, readyAt: true, assignedAt: true,
          pickedUpAt: true, deliveredAt: true, cancelledAt: true, expectedArrivalAt: true,
        },
      });
      if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
      if (customerId !== undefined && order.customerId !== customerId.toLowerCase()) {
        throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
      }

      const observed = order.assignedRiderId && activeTrackingStatuses.includes(order.status)
        ? await tracking.getSnapshot(orderId) : null;
      // Discard Redis evidence if a newer read observed a different assignment or phase.
      const sample = observed?.status === order.status && observed?.rider_id === order.assignedRiderId ? observed : null;
      const assigned = order.assignedRiderId !== null;
      const baseline = order.expectedArrivalAt?.toISOString() ?? sample?.expected_arrival_at ?? null;
      const position = sample?.rider_location;
      const trackingFacts = {
        rider_online: sample?.rider_online ?? null,
        rider_location: position ? {
          lat: Number(position.lat.toFixed(3)),
          lng: Number(position.lng.toFixed(3)),
          last_seen_at: position.last_seen_at,
        } : null,
        eta_seconds: order.status === OrderStatus.DELIVERED ? 0 : sample?.eta_seconds ?? null,
        estimated_arrival_at: order.status === OrderStatus.DELIVERED
          ? order.deliveredAt?.toISOString() ?? null : sample?.estimated_arrival_at ?? null,
        expected_arrival_at: baseline,
      };

      return {
        status: {
          status: order.status, payment_status: order.paymentStatus, dispatch_status: assigned ? 'ASSIGNED' : 'UNASSIGNED',
          created_at: order.createdAt.toISOString(), paid_at: order.paidAt?.toISOString() ?? null,
          accepted_at: order.acceptedAt?.toISOString() ?? null, ready_at: order.readyAt?.toISOString() ?? null,
          assigned_at: order.assignedAt?.toISOString() ?? null, picked_up_at: order.pickedUpAt?.toISOString() ?? null,
          delivered_at: order.deliveredAt?.toISOString() ?? null, cancelled_at: order.cancelledAt?.toISOString() ?? null,
        },
        tracking: trackingFacts,
        delay: classify({
          ...order,
          assigned,
          riderOnline: trackingFacts.rider_online,
          lastSeenAt: position ? new Date(position.last_seen_at) : null,
          expectedArrivalAt: baseline ? new Date(baseline) : null,
        }),
      };
    },
  };
}

export type SupportEvidence = ReturnType<typeof createSupportEvidence>;
export type OrderEvidence = Awaited<ReturnType<SupportEvidence['read']>>;
