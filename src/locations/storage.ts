import type Redis from 'ioredis';
import { z } from 'zod';

export const geoLatitudeLimit = 85.05112878;
export const coordinatesSchema = z.object({
  lat: z.number().min(-geoLatitudeLimit).max(geoLatitudeLimit),
  lng: z.number().min(-180).max(180),
}).strict();

export type Coordinates = z.infer<typeof coordinatesSchema>;
type RiderLocation = Coordinates & { id: string };
export type LocationStorage = ReturnType<typeof createLocationStorage>;

export function createLocationStorage(redis: Redis, prefix = 'tomato') {
  const geoKey = `${prefix}:riders:geo`;
  const lastSeenKey = `${prefix}:riders:last-seen`;

  return {
    async write(locations: RiderLocation[], observedAt = Date.now()) {
      if (!locations.length) return;
      // Apply each location and its freshness together, ignoring older observations.
      await redis.eval(`
        local timestamp = tonumber(ARGV[1])
        for i = 2, #ARGV, 3 do
          local id = ARGV[i]
          local previous = redis.call('ZSCORE', KEYS[2], id)
          if not previous or tonumber(previous) <= timestamp then
            redis.call('GEOADD', KEYS[1], ARGV[i+1], ARGV[i+2], id)
            redis.call('ZADD', KEYS[2], timestamp, id)
          end
        end
      `, 2, geoKey, lastSeenKey, observedAt,
      ...locations.flatMap(({ id, lng, lat }) => [id, lng, lat]));
    },

    async remove(ids: string[]) {
      if (!ids.length) return;
      const results = await redis.multi().zrem(geoKey, ...ids).zrem(lastSeenKey, ...ids).exec();
      if (!results || results.some(([error]) => error)) throw new Error('Location cleanup failed');
    },
  };
}
