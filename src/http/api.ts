import type { PrismaClient } from '@prisma/client';
import express, { Router } from 'express';
import type Redis from 'ioredis';
import type { Logger } from 'pino';
import { authRoutes } from '../auth/routes';
import { createTokens } from '../auth/tokens';
import type { Config } from '../config';
import type { ScheduleDispatch } from '../dispatch/queue';
import { offerRoutes } from '../dispatch/routes';
import { createDispatchService } from '../dispatch/service';
import { evaluatorRoutes } from '../eval/routes';
import { riderLocationRoutes } from '../locations/routes';
import { createLocationStorage } from '../locations/storage';
import { HttpError } from './errors';
import { createDemo, demoSessionSeconds } from '../demo/routes';
import { orderRoutes } from '../orders/routes';
import { paymentRoutes } from '../payments/routes';
import { trackingRoutes } from '../tracking/routes';
import type { TrackingRuntime } from '../tracking/runtime';
import { createTrackingService } from '../tracking/service';
import { createSupportEvidence } from '../support/evidence';
import { createGeminiProvider, type SupportProvider } from '../support/gemini';
import { supportRoutes } from '../support/routes';

export function apiRoutes(
  config: Config, database: PrismaClient, redis: Redis, logger: Logger,
  locationPrefix?: string, scheduleDispatch?: ScheduleDispatch, tracking?: TrackingRuntime,
  provider: SupportProvider | undefined = createGeminiProvider(config),
) {
  const router = Router();
  const demo = config.DEMO_ENABLED ? createDemo() : undefined;
  const { issue, authenticate } = createTokens(config.JWT_SECRET, config.JWT_TTL_SECONDS, demo?.active);
  const json = express.json({ limit: '100kb' });
  const locations = createLocationStorage(redis, locationPrefix ?? config.REDIS_NAMESPACE, {
    offlineAfterSeconds: config.RIDER_OFFLINE_THRESHOLD_SECONDS,
    searchRadiusKm: config.DISPATCH_SEARCH_RADIUS_KM,
  });
  router.use('/riders', riderLocationRoutes(database, locations, authenticate, tracking?.notifications));
  router.use('/riders', offerRoutes(createDispatchService(database, locations, config, tracking?.notifications), authenticate));
  router.use('/auth', json, authRoutes(database, issue));
  if (tracking) router.use('/orders', trackingRoutes(tracking, authenticate));
  router.use('/orders', orderRoutes(database, authenticate, logger, scheduleDispatch, tracking?.notifications, demo?.allowOrder));
  const trackingService = tracking?.service ?? createTrackingService(database, locations, config);
  router.use(supportRoutes(authenticate, createSupportEvidence(database, trackingService, config), config, provider, demo?.allowSupport));
  router.use('/payments', paymentRoutes(
    database, config.PAYMENT_WEBHOOK_SECRET, config.PAYMENT_SIGNATURE_TOLERANCE_SECONDS, tracking?.notifications,
  ));
  if (demo) router.use('/demo', demo.routes({
    database, locations, logger, authenticate, config, tracking: tracking?.notifications,
    issue: actor => issue({ ...actor, demo: true }, demoSessionSeconds),
  }));
  if (config.EVAL_ACTORS_ENABLED) {
    router.use('/eval', json, evaluatorRoutes({
      database,
      locations,
      issue,
      maxActors: config.EVAL_MAX_ACTORS,
      maxCapacity: config.EVAL_MAX_RIDER_CAPACITY,
      logger,
    }));
  } else {
    router.post('/eval/actors', () => {
      throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
    });
  }
  return router;
}
