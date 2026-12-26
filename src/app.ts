import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import type { Router } from 'express';
import type { Logger } from 'pino';
import swaggerUi from 'swagger-ui-express';
import { openapi } from './docs/openapi';
import { healthRoutes, type ReadinessChecks } from './health/routes';
import { errorHandler, HttpError } from './http/errors';

import { rawJson } from './http/raw-json';

export function createApp(dependencies: { checks: ReadinessChecks; logger: Logger; api?: Router }) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api/payments/webhook', rawJson);
  if (dependencies.api) app.use('/api', dependencies.api);
  app.use(express.json({ limit: '100kb' }));
  app.use(healthRoutes(dependencies.checks));
  app.get('/docs/openapi.json', (_request, response) => response.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  const frontend = resolve(__dirname, '../web/dist');
  if (existsSync(resolve(frontend, 'index.html'))) app.use(express.static(frontend, { redirect: false }));
  app.use((_request, _response, next) => next(new HttpError(404, 'NOT_FOUND', 'Resource not found')));
  app.use(errorHandler(dependencies.logger));
  return app;
}
