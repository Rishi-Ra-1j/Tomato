import type { Prisma } from '@prisma/client';
import { HttpError } from '../http/errors';

export async function lockOrder(transaction: Prisma.TransactionClient, id: string) {
  const locked = await transaction.$queryRaw<{ id: string }[]>`SELECT id FROM "Order" WHERE id = ${id}::uuid FOR UPDATE`;
  if (!locked.length) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return transaction.order.findUniqueOrThrow({ where: { id } });
}
