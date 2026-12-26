import { Role } from '@prisma/client';
import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { HttpError } from '../http/errors';

export type Actor = { id: string; role: Role; demo?: true };

declare global {
  namespace Express {
    interface Request {
      actor?: Actor;
    }
  }
}

const claims = z.object({
  sub: z.string().uuid(),
  role: z.nativeEnum(Role),
  demo: z.literal(true).optional(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
}).refine(value => value.exp > value.iat);

export function unauthorized() {
  return new HttpError(401, 'UNAUTHORIZED', 'Authentication failed');
}

export function createTokens(secret: string, lifetimeSeconds: number, demoActive?: (actorId: string) => boolean) {
  function issue(actor: Actor, expiresIn = lifetimeSeconds) {
    return jwt.sign({ role: actor.role, ...(actor.demo && { demo: true }) }, secret, {
      algorithm: 'HS256',
      subject: actor.id,
      expiresIn,
    });
  }

  const authenticate: RequestHandler = (request, _response, next) => {
    const token = /^Bearer ([^\s,]+)$/i.exec(request.get('authorization') ?? '')?.[1];
    if (!token) return next(unauthorized());

    try {
      const parsed = claims.parse(jwt.verify(token, secret, { algorithms: ['HS256'] }));
      if (parsed.iat > Math.floor(Date.now() / 1000)) return next(unauthorized());
      if (parsed.demo && !demoActive?.(parsed.sub)) return next(unauthorized());
      request.actor = { id: parsed.sub, role: parsed.role, ...(parsed.demo && { demo: true }) };
    } catch {
      return next(unauthorized());
    }
    next();
  };

  return { issue, authenticate };
}

export function requireRole(...allowed: Role[]): RequestHandler {
  return (request, _response, next) => {
    if (!request.actor) return next(unauthorized());
    if (!allowed.includes(request.actor.role)) {
      return next(new HttpError(403, 'FORBIDDEN', 'Operation is forbidden'));
    }
    next();
  };
}
