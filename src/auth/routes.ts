import type { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../http/validation';
import { emailSchema, passwordSchema } from './passwords';
import { unauthorized, type Actor } from './tokens';

const loginSchema = z.object({ email: emailSchema, password: passwordSchema }).strict();

// Fixed dummy hash with the same cost as seeded accounts.
const dummyHash = '$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6Ttx4qfYspGITQEQ.7y5Q28/9OM7S';

export function authRoutes(database: PrismaClient, issue: (actor: Actor) => string) {
  const router = Router();

  router.post('/login', async (request, response) => {
    const { email, password } = validate(loginSchema, request.body);
    const account = await database.user.findUnique({
      where: { email },
      select: { id: true, role: true, passwordHash: true },
    });
    const valid = await bcrypt.compare(password, account?.passwordHash ?? dummyHash);
    if (!account?.passwordHash || !valid) throw unauthorized();

    const user = { id: account.id, role: account.role };
    response.json({ token: issue(user), user });
  });

  return router;
}
