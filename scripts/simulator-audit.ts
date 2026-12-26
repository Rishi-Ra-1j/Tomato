import { PrismaClient } from '@prisma/client';

export async function auditSimulation(url: string, orderIds: string[], riderIds: string[]) {
  const database = new PrismaClient({ datasourceUrl: url });
  try {
    return await database.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      const orders = await tx.order.findMany({
        where: { id: { in: orderIds } },
        select: { status: true, paymentStatus: true, assignedRiderId: true,
          offers: { select: { status: true, riderId: true } }, _count: { select: { payments: true } } },
      });
      const riders = await tx.riderProfile.findMany({ where: { userId: { in: riderIds } } });
      const violations = {
        missingOrders: orderIds.length - orders.length, missingRiders: riderIds.length - riders.length,
        multipleAccepted: 0, multiplePending: 0, invalidCounters: 0, capacityExceeded: 0,
        reservedMismatch: 0, assignedMismatch: 0, assignmentMismatch: 0, paymentMismatch: 0,
      };
      const pending = new Map<string, number>();
      const active = new Map<string, number>();
      let expiredOffers = 0;
      for (const order of orders) {
        const accepted = order.offers.filter(offer => offer.status === 'ACCEPTED');
        const reserved = order.offers.filter(offer => offer.status === 'PENDING');
        if (accepted.length > 1) violations.multipleAccepted++;
        if (reserved.length > 1) violations.multiplePending++;
        if (accepted.length !== Number(Boolean(order.assignedRiderId))
          || accepted.some(offer => offer.riderId !== order.assignedRiderId)) violations.assignmentMismatch++;
        if (order._count.payments !== Number(order.paymentStatus === 'PAID')) violations.paymentMismatch++;
        for (const offer of reserved) pending.set(offer.riderId, (pending.get(offer.riderId) ?? 0) + 1);
        if (order.assignedRiderId && (order.status === 'READY' || order.status === 'PICKED_UP')) {
          active.set(order.assignedRiderId, (active.get(order.assignedRiderId) ?? 0) + 1);
        }
        expiredOffers += order.offers.filter(offer => offer.status === 'EXPIRED').length;
      }
      for (const rider of riders) {
        if (rider.assignedCount < 0 || rider.reservedCount < 0) violations.invalidCounters++;
        if (rider.assignedCount + rider.reservedCount > rider.capacity) violations.capacityExceeded++;
        if (rider.reservedCount !== (pending.get(rider.userId) ?? 0)) violations.reservedMismatch++;
        if (rider.assignedCount !== (active.get(rider.userId) ?? 0)) violations.assignedMismatch++;
      }
      return {
        passed: Object.values(violations).every(count => count === 0),
        orders: orders.length, riders: riders.length,
        delivered: orders.filter(order => order.status === 'DELIVERED').length,
        paid: orders.filter(order => order.paymentStatus === 'PAID').length,
        expiredOffers, violations,
      };
    }, { timeout: 10000 });
  } finally {
    await database.$disconnect();
  }
}
