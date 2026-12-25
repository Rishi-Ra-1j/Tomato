import type { z } from 'zod';
import { HttpError } from './errors';

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(400, 'INVALID_INPUT', 'Request validation failed');
  }
  return result.data;
}
