import 'dotenv/config';
import { PrismaClient, Role } from '@prisma/client';
import { hashPassword, passwordSchema } from '../src/auth/passwords';
import { loadConfig } from '../src/config';

async function seed() {
  const config = loadConfig(process.env);
  if (config.NODE_ENV !== 'development') throw new Error('Development environment required');

  const input = passwordSchema.safeParse(process.env.DEV_SEED_PASSWORD);
  if (!input.success || input.data.length < 12) throw new Error('Invalid development seed password');
  const passwordHash = await hashPassword(input.data);
  const database = new PrismaClient({ datasourceUrl: config.DATABASE_URL });

  try {
    await database.$transaction(async transaction => {
      for (const role of Object.values(Role)) {
        const email = `${role.toLowerCase()}@tomato.test`;
        const existing = await transaction.user.findUnique({ where: { email }, select: { role: true } });
        if (existing && existing.role !== role) throw new Error('Seed account role mismatch');
        const { id } = await transaction.user.upsert({
          where: { email },
          create: { email, role, passwordHash },
          update: { passwordHash },
          select: { id: true },
        });
        if (role === Role.RIDER) {
          await transaction.riderProfile.upsert({
            where: { userId: id }, create: { userId: id, capacity: 2 }, update: {},
          });
        }
        if (role === Role.RESTAURANT) {
          await transaction.restaurantProfile.upsert({
            where: { userId: id }, create: { userId: id, lat: 25.5941, lng: 85.1376 }, update: {},
          });
        }
      }
    });
    console.log('Development accounts seeded');
  } finally {
    await database.$disconnect();
  }
}

void seed().catch(() => {
  console.error('Development seed failed. Check the development environment, seed password and database connection.');
  process.exitCode = 1;
});
