import type { PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import type Redis from 'ioredis';
import type { Logger } from 'pino';
import type { Config } from '../config';
import { HttpError } from '../http/errors';
import type { LocationStorage } from '../locations/storage';
import { activeTrackingStatuses, createTrackingService, isTerminal, type TrackingSnapshot } from './service';

export interface TrackingNotifications {
  status(orderId: string): Promise<void>;
  assignment(orderId: string): Promise<void>;
  location(riderId: string): Promise<void>;
}

type EventName = 'snapshot' | 'status' | 'assignment' | 'location';
type Subscriber = { response: Response; initialized: boolean };
type Stream = {
  clients: Set<Subscriber>;
  previous?: TrackingSnapshot;
  pending: boolean;
  running?: Promise<void>;
};
type Settings = Pick<Config,
  'TRACKING_HEARTBEAT_MS' | 'TRACKING_REFRESH_MS' | 'TRACKING_ROAD_MULTIPLIER' |
  'TRACKING_AVERAGE_SPEED_KMH' | 'RIDER_OFFLINE_THRESHOLD_SECONDS'>;

function changes(previous: TrackingSnapshot | undefined, snapshot: TrackingSnapshot): EventName[] {
  if (!previous) return [];
  const events: EventName[] = [];
  if (previous.status !== snapshot.status || previous.payment_status !== snapshot.payment_status) events.push('status');
  if (previous.rider_id !== snapshot.rider_id) events.push('assignment');
  if (events.length) return events;
  if (previous.rider_online !== snapshot.rider_online
    || JSON.stringify(previous.rider_location) !== JSON.stringify(snapshot.rider_location)
    || previous.expected_arrival_at !== snapshot.expected_arrival_at
    || previous.eta_seconds !== snapshot.eta_seconds) {
    events.push('location');
  }
  return events;
}

export function createTrackingRuntime(
  database: PrismaClient, redis: Redis, locations: LocationStorage, config: Settings, logger: Logger, prefix = 'tomato',
) {
  const service = createTrackingService(database, locations, config);
  const streams = new Map<string, Stream>();
  const channelPrefix = `${prefix}:tracking:`;
  const pattern = `${channelPrefix}*`;
  let subscriber: Redis | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let closed = false;

  async function publish(orderId: string) {
    try {
      await redis.publish(channelPrefix + orderId, 'refresh');
    } catch {
      logger.warn({ orderId }, 'Tracking notification unavailable');
    }
  }

  async function initializeBaseline(orderId: string) {
    try {
      await service.getSnapshot(orderId);
    } catch {
      logger.warn({ orderId }, 'Tracking baseline initialization failed');
    }
  }

  const notifications: TrackingNotifications = {
    status: publish,
    async assignment(orderId) {
      await initializeBaseline(orderId);
      await publish(orderId);
    },
    async location(riderId) {
      try {
        const orders = await database.order.findMany({
          where: { assignedRiderId: riderId, status: { in: activeTrackingStatuses } },
          select: { id: true, expectedArrivalAt: true },
        });
        await Promise.all(orders.map(async order => {
          if (!order.expectedArrivalAt) await initializeBaseline(order.id);
          await publish(order.id);
        }));
      } catch {
        logger.warn({ riderId }, 'Tracking location notification unavailable');
      }
    },
  };

  function write(response: Response, frame: string): boolean {
    if (response.destroyed || response.writableEnded) return false;
    if (response.write(frame)) return true;
    // Close slow streams rather than queueing additional snapshots behind a congested socket.
    response.destroy();
    return false;
  }

  function end(stream: Stream) {
    for (const { response } of stream.clients) response.end();
    stream.clients.clear();
  }

  async function drain(orderId: string, stream: Stream) {
    while (stream.pending && stream.clients.size && !closed) {
      stream.pending = false;
      // Connections attached while this read is in flight get their own fresh read.
      const clients = [...stream.clients];
      try {
        const snapshot = await service.getSnapshot(orderId);
        if (closed || streams.get(orderId) !== stream) return;
        if (!snapshot) {
          end(stream);
          return;
        }
        const terminal = isTerminal(snapshot.status);
        const events = terminal ? ['status'] as const : changes(stream.previous, snapshot);
        stream.previous = snapshot;
        const data = JSON.stringify(snapshot);
        for (const client of clients) {
          if (!stream.clients.has(client)) continue;
          const names = client.initialized ? events : ['snapshot'];
          client.initialized = true;
          for (const name of names) {
            if (!write(client.response, `event: ${name}\ndata: ${data}\n\n`)) break;
          }
          if (terminal) client.response.end();
        }
      } catch {
        logger.warn({ orderId }, 'Tracking snapshot refresh failed');
      }
    }
  }

  function refresh(orderId: string): Promise<void> {
    const stream = streams.get(orderId);
    if (!stream || closed) return Promise.resolve();
    stream.pending = true;
    if (!stream.running) {
      stream.running = drain(orderId, stream).finally(() => {
        stream.running = undefined;
        if (stream.pending && streams.get(orderId) === stream) void refresh(orderId);
      });
    }
    return stream.running;
  }

  async function refreshBatch() {
    if (polling || closed) return;
    polling = true;
    try {
      const ids: string[] = [];
      for (const id of streams.keys()) {
        ids.push(id);
        if (ids.length === 25) break;
      }
      for (const id of ids) {
        const stream = streams.get(id)!;
        streams.delete(id);
        streams.set(id, stream);
      }
      // Rotate to bound database reads per tick and give each order a refresh.
      await Promise.all(ids.map(refresh));
    } finally {
      polling = false;
    }
  }

  return {
    service,
    notifications,
    open(orderId: string, response: Response) {
      if (closed) throw new HttpError(503, 'TRACKING_UNAVAILABLE', 'Tracking is unavailable');
      if (response.destroyed) return;
      let stream = streams.get(orderId);
      if (!stream) {
        stream = { clients: new Set(), pending: false };
        streams.set(orderId, stream);
      }
      const activeStream = stream;
      const client = { response, initialized: false };
      stream.clients.add(client);
      response.once('close', () => {
        activeStream.clients.delete(client);
        if (!activeStream.clients.size && streams.get(orderId) === activeStream) streams.delete(orderId);
      });
      response.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      void refresh(orderId);
    },
    start() {
      if (subscriber || closed) return;
      const connection = redis.duplicate({
        lazyConnect: true, enableOfflineQueue: false, autoResubscribe: false, commandTimeout: 1500,
        connectionName: prefix + ':tracking-subscriber',
      });
      subscriber = connection;
      connection.on('error', () => logger.warn('Tracking subscriber Redis connection failed'));
      connection.on('ready', () => {
        if (closed) return;
        void connection.psubscribe(pattern).then(() => refreshBatch())
          .catch(() => logger.warn('Tracking subscription unavailable'));
      });
      connection.on('pmessage', (_pattern, channel) => {
        if (channel.startsWith(channelPrefix)) void refresh(channel.slice(channelPrefix.length));
      });
      void connection.connect().catch(() => logger.warn('Tracking subscriber initial connection failed'));

      heartbeat = setInterval(() => {
        for (const stream of streams.values()) {
          for (const { response } of stream.clients) write(response, ': heartbeat\n\n');
        }
      }, config.TRACKING_HEARTBEAT_MS);
      heartbeat.unref();
      poll = setInterval(() => { void refreshBatch(); }, config.TRACKING_REFRESH_MS);
      poll.unref();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(poll);
      const active = [...streams.values()];
      streams.clear();
      for (const stream of active) end(stream);
      const connection = subscriber;
      const unsubscribe = async () => {
        try {
          if (connection?.status === 'ready') await connection.punsubscribe(pattern);
        } catch {
          logger.warn('Tracking unsubscribe failed');
        } finally {
          connection?.disconnect();
        }
      };
      await Promise.all([unsubscribe(), ...active.map(stream => stream.running)]);
    },
  };
}

export type TrackingRuntime = ReturnType<typeof createTrackingRuntime>;
