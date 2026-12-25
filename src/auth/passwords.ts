import bcrypt from 'bcryptjs';
import { z } from 'zod';

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const passwordSchema = z.string().min(1).refine(password => !bcrypt.truncates(password));

export function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}
