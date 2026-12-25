import { Role, type PrismaClient } from '@prisma/client';
import { json, Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/tokens';
import { HttpError } from '../http/errors';
import { validate } from '../http/validation';
import type { TrackingNotifications } from '../tracking/runtime';
import { coordinatesSchema, type LocationStorage } from './storage';

const uuid = z.string().uuid().transform(value => value.toLowerCase());

export function riderLocationRoutes(
  database: PrismaClient, locations: LocationStorage, authenticate: RequestHandler, tracking?: TrackingNotifications,
) {
  const router = Router();

  router.post('/:id/location', authenticate, requireRole(Role.RIDER), json({ limit: '100kb' }), async (request, response) => {
    const observedAt = Date.now();
    const id = validate(uuid, request.params.id);
    if (id !== request.actor!.id.toLowerCase()) {
      throw new HttpError(403, 'FORBIDDEN', 'Operation is forbidden');
    }
    const coordinates = validate(coordinatesSchema, request.body);
    const rider = await database.riderProfile.findUnique({ where: { userId: id }, select: { userId: true } });
    if (!rider) throw new HttpError(404, 'RIDER_NOT_FOUND', 'Rider profile not found');

    const [current] = await locations.write([{ id, ...coordinates }], observedAt).catch(() => {
      throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'Rider location storage is unavailable');
    });
    if (!current) throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'Rider location storage is unavailable');
    if (current.accepted) await tracking?.location(id);
    response.json({
      rider_id: id,
      lat: current.lat,
      lng: current.lng,
      last_seen_at: new Date(current.lastSeenAt).toISOString(),
    });
  });

  return router;
}
