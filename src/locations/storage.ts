import type Redis from 'ioredis';
import { z } from 'zod';

export const geoLatitudeLimit = 85.05112878;
export const coordinatesSchema = z.object({
  lat: z.number().min(-geoLatitudeLimit).max(geoLatitudeLimit),
  lng: z.number().min(-180).max(180),
}).strict();

export type Coordinates = z.infer<typeof coordinatesSchema>;
type RiderLocation = Coordinates & { id: string };
type Observation = RiderLocation & { lastSeenAt: number };
type RedisObservation = [string, string, string | number];
type WriteObservation = Observation & { accepted: boolean };
type RedisWriteObservation = [...RedisObservation, number];
type NearbyRider = { id: string; distanceKm: number };
export type LocationStorage = ReturnType<typeof createLocationStorage>;

export function createLocationStorage(
  redis: Redis,
  prefix = 'tomato',
  { offlineAfterSeconds = 60, searchRadiusKm = 5 } = {},
) {
  const geoKey = `${prefix}:riders:geo`;
  const lastSeenKey = `${prefix}:riders:last-seen`;
  const cutoff = (now: number) => now - offlineAfterSeconds * 1000;

  function observation(id: string, values: RedisObservation | RedisWriteObservation): Observation {
    const [lng, lat, lastSeenAt] = values;
    return { id, lng: Number(lng), lat: Number(lat), lastSeenAt: Number(lastSeenAt) };
  }

  async function get(id: string): Promise<Observation | null> {
    const result = await redis.eval(`
      local point = redis.call('GEOPOS', KEYS[1], ARGV[1])[1]
      local lastSeen = redis.call('ZSCORE', KEYS[2], ARGV[1])
      if not point or not lastSeen then return false end
      return {point[1], point[2], lastSeen}
    `, 2, geoKey, lastSeenKey, id) as RedisObservation | null;
    return result ? observation(id, result) : null;
  }

  return {
    async write(locations: RiderLocation[], observedAt = Date.now()): Promise<WriteObservation[]> {
      if (!locations.length) return [];
      // Return the accepted sample, or the current stored sample if the write was older.
      const results = await redis.eval(`
        local timestamp = tonumber(ARGV[1])
        local result = {}
        for i = 2, #ARGV, 3 do
          local id, lng, lat = ARGV[i], ARGV[i+1], ARGV[i+2]
          local previous = redis.call('ZSCORE', KEYS[2], id)
          if not previous or tonumber(previous) <= timestamp then
            redis.call('GEOADD', KEYS[1], lng, lat, id)
            redis.call('ZADD', KEYS[2], timestamp, id)
            result[#result+1] = {lng, lat, timestamp, 1}
          else
            local point = redis.call('GEOPOS', KEYS[1], id)[1]
            if not point then
              return redis.error_reply('Rider freshness has no corresponding location')
            end
            result[#result+1] = {point[1], point[2], previous, 0}
          end
        end
        return result
      `, 2, geoKey, lastSeenKey, observedAt,
      ...locations.flatMap(({ id, lng, lat }) => [id, lng, lat])) as RedisWriteObservation[];

      return results.map((values, index) => ({
        ...observation(locations[index]!.id, values), accepted: values[3] === 1,
      }));
    },

    get,

    async isOnline(id: string, now = Date.now()): Promise<boolean> {
      const current = await get(id);
      return current !== null && current.lastSeenAt > cutoff(now);
    },

    async findNearbyOnline(
      { lat, lng }: Coordinates, radiusKm = searchRadiusKm, now = Date.now(),
    ): Promise<NearbyRider[]> {
      const results = await redis.eval(`
        local candidates = redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[1], ARGV[2],
          'BYRADIUS', ARGV[3], 'm', 'WITHDIST')
        local cutoff = tonumber(ARGV[4])
        local online = {}
        for _, candidate in ipairs(candidates) do
          local lastSeen = redis.call('ZSCORE', KEYS[2], candidate[1])
          if lastSeen and tonumber(lastSeen) > cutoff then
            online[#online+1] = candidate
          end
        end
        return online
      `, 2, geoKey, lastSeenKey, lng, lat, radiusKm * 1000, cutoff(now)) as [string, string][];

      return results.map(([id, meters]) => ({ id, distanceKm: Number(meters) / 1000 }))
        .sort((a, b) => a.distanceKm - b.distanceKm || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
    },

    async remove(ids: string[]) {
      if (!ids.length) return;
      const results = await redis.multi().zrem(geoKey, ...ids).zrem(lastSeenKey, ...ids).exec();
      if (!results || results.some(([error]) => error)) throw new Error('Location cleanup failed');
    },
  };
}
