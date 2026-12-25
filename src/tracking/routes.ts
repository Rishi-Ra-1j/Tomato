import { Role } from '@prisma/client';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/tokens';
import { validate } from '../http/validation';
import type { TrackingRuntime } from './runtime';

const uuid = z.string().uuid().transform(value => value.toLowerCase());

export function trackingRoutes(tracking: TrackingRuntime, authenticate: RequestHandler) {
  const router = Router();
  router.get('/:id/track', authenticate, requireRole(Role.CUSTOMER), async (request, response) => {
    const id = validate(uuid, request.params.id);
    await tracking.service.authorize(id, request.actor!.id);
    tracking.open(id, response);
  });
  return router;
}
