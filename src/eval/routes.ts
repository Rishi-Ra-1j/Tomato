import { randomUUID } from 'node:crypto';
import { Role, type PrismaClient } from '@prisma/client';
import { Router } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Actor } from '../auth/tokens';
import { HttpError } from '../http/errors';
import { validate } from '../http/validation';
import { coordinatesSchema, geoLatitudeLimit, type Coordinates, type LocationStorage } from '../locations/storage';

function nearby({ lat, lng }: Coordinates): Coordinates {
  // Destination on a sphere, within 250 m of the request center.
  const radians = Math.PI / 180;
  const latitude = lat * radians;
  const bearing = Math.random() * 2 * Math.PI;
  const distance = Math.sqrt(Math.random()) * 250 / 6371000;
  const endLat = Math.asin(
    Math.sin(latitude) * Math.cos(distance) + Math.cos(latitude) * Math.sin(distance) * Math.cos(bearing),
  );
  const deltaLng = Math.atan2(
    Math.sin(bearing) * Math.sin(distance) * Math.cos(latitude),
    Math.cos(distance) - Math.sin(latitude) * Math.sin(endLat),
  );
  return {
    lat: Math.max(-geoLatitudeLimit, Math.min(geoLatitudeLimit, endLat / radians)),
    lng: ((lng + deltaLng / radians + 540) % 360) - 180,
  };
}

type Dependencies = {
  database: PrismaClient;
  locations: LocationStorage;
  issue: (actor: Actor) => string;
  maxActors: number;
  maxCapacity: number;
  logger: Logger;
};

export async function provisionActors(
  { database, locations, issue, logger }: Omit<Dependencies, 'maxActors' | 'maxCapacity'>,
  input: { riders: number; restaurants: number; customers: number; near: Coordinates; rider_capacity: number },
  actorDomain = 'eval.invalid',
) {
  const riders = Array.from({ length: input.riders }, () => ({ id: randomUUID(), ...nearby(input.near) }));
  const restaurants = Array.from({ length: input.restaurants }, () => ({ id: randomUUID(), ...nearby(input.near) }));
  const customers = Array.from({ length: input.customers }, () => ({ id: randomUUID() }));
  const actors = [
    ...riders.map(({ id }) => ({ id, role: Role.RIDER })),
    ...restaurants.map(({ id }) => ({ id, role: Role.RESTAURANT })),
    ...customers.map(({ id }) => ({ id, role: Role.CUSTOMER })),
  ];

  try {
    await database.$transaction(async transaction => {
      await transaction.user.createMany({
        data: actors.map(actor => ({ ...actor, email: `${actor.id}@${actorDomain}`, passwordHash: null })),
      });
      if (restaurants.length) {
        await transaction.restaurantProfile.createMany({
          data: restaurants.map(({ id, lat, lng }) => ({ userId: id, lat, lng })),
        });
      }
      if (riders.length) {
        await transaction.riderProfile.createMany({
          data: riders.map(({ id }) => ({
            userId: id, capacity: input.rider_capacity, assignedCount: 0, reservedCount: 0,
          })),
        });
      }
    });

    try {
      await locations.write(riders);
    } catch {
      const ids = actors.map(({ id }) => id);
      const cleanup = await Promise.allSettled([
        locations.remove(riders.map(({ id }) => id)),
        database.$transaction([
          database.riderProfile.deleteMany({ where: { userId: { in: ids } } }),
          database.restaurantProfile.deleteMany({ where: { userId: { in: ids } } }),
          database.user.deleteMany({ where: { id: { in: ids } } }),
        ]),
      ]);
      if (cleanup.some(result => result.status === 'rejected')) {
        logger.warn('Evaluator actor cleanup incomplete');
      }
      throw new Error('Location initialization failed');
    }
  } catch {
    logger.warn('Evaluator actor provisioning failed');
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', 'Actor provisioning is unavailable');
  }

  return {
    riders: riders.map(({ id }) => ({ id, token: issue({ id, role: Role.RIDER }), capacity: input.rider_capacity })),
    restaurants: restaurants.map(({ id }) => ({ id, token: issue({ id, role: Role.RESTAURANT }) })),
    customers: customers.map(({ id }) => ({ id, token: issue({ id, role: Role.CUSTOMER }) })),
  };
}

export function evaluatorRoutes({ database, locations, issue, maxActors, maxCapacity, logger }: Dependencies) {
  const router = Router();
  const count = z.number().int().min(0).max(maxActors);
  const schema = z.object({
    riders: count,
    restaurants: count,
    customers: count,
    near: coordinatesSchema,
    rider_capacity: z.number().int().min(1).max(maxCapacity),
  }).strict().refine(input => {
    const total = input.riders + input.restaurants + input.customers;
    return total > 0 && total <= maxActors;
  });

  router.post('/actors', async (request, response) => {
    const input = validate(schema, request.body);
    response.status(201).json(await provisionActors({ database, locations, issue, logger }, input));
  });

  return router;
}
