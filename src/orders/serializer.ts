import type { Order } from '@prisma/client';

export function serializeOrder(order: Order, details = false) {
  const summary = {
    id: order.id,
    status: order.status,
    total: order.total.toNumber(),
    payment_status: order.paymentStatus,
    dispatch_status: order.assignedRiderId ? 'ASSIGNED' : 'UNASSIGNED',
    rider_id: order.assignedRiderId,
  };

  if (!details) return summary;

  return {
    ...summary,
    restaurant_id: order.restaurantId,
    items: order.items,
    delivery_location: { lat: order.deliveryLat, lng: order.deliveryLng },
    created_at: order.createdAt,
    paid_at: order.paidAt,
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    assigned_at: order.assignedAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
    expected_arrival_at: order.expectedArrivalAt,
  };
}
