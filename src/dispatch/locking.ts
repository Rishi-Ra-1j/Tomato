import type { Prisma } from '@prisma/client';

export async function lockRider(transaction: Prisma.TransactionClient, id: string) {
  const rows = await transaction.$queryRaw<{ userId: string }[]>
    `SELECT "userId" FROM "RiderProfile" WHERE "userId" = ${id}::uuid FOR UPDATE`;
  if (!rows.length) return null;
  return transaction.riderProfile.findUniqueOrThrow({ where: { userId: id } });
}

export async function lockOffer(transaction: Prisma.TransactionClient, id: string) {
  const rows = await transaction.$queryRaw<{ id: string }[]>
    `SELECT id FROM "DispatchOffer" WHERE id = ${id}::uuid FOR UPDATE`;
  if (!rows.length) return null;
  return transaction.dispatchOffer.findUniqueOrThrow({ where: { id } });
}

export async function databaseClock(database: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  const [row] = await database.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row!.now;
}
