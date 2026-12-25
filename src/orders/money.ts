import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { HttpError } from '../http/errors';

export const maximumMoney = new Prisma.Decimal('9999999999.99');

export const money = z.number().finite().min(0).max(maximumMoney.toNumber())
  .refine(value => new Prisma.Decimal(value).decimalPlaces() <= 2);

type SourceReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

// Node 22 exposes the numeric token, so precision validation survives JSON number rounding.
export function readMoneyPayload(raw: Buffer | undefined, field: 'price' | 'amount'): unknown {
  if (!raw) return undefined;

  const reviver: SourceReviver = (key, value, context) => {
    if (key !== field || typeof value !== 'number') return value;
    const source = context?.source;
    if (!source || !Number.isFinite(value)) {
      throw new HttpError(400, 'INVALID_AMOUNT', 'Invalid monetary value');
    }
    const decimal = new Prisma.Decimal(source);
    const underflow = decimal.isZero() && /[1-9]/.test(source.split(/e/i, 1)[0] ?? '');
    if (underflow || decimal.isNegative() || decimal.decimalPlaces() > 2 || decimal.gt(maximumMoney)) {
      throw new HttpError(400, 'INVALID_AMOUNT', 'Invalid monetary value');
    }
    return value;
  };
  return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''), reviver);
}
