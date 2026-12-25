import express from 'express';
import type { Request } from 'express';
import type { Logger } from 'pino';
import swaggerUi from 'swagger-ui-express';
import { openapi } from './docs/openapi';
import { healthRoutes, type ReadinessChecks } from './health/routes';
import { errorHandler, HttpError } from './http/errors';

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export function createApp(dependencies: { checks: ReadinessChecks; logger: Logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api/payments/webhook', express.json({
    limit: '100kb',
    inflate: false,
    verify(request, _response, body) {
      (request as RawBodyRequest).rawBody = Buffer.from(body);
    },
  }));
  app.use(express.json({ limit: '100kb' }));
  app.use(healthRoutes(dependencies.checks));
  app.get('/docs/openapi.json', (_request, response) => response.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
  app.use((_request, _response, next) => next(new HttpError(404, 'NOT_FOUND', 'Resource not found')));
  app.use(errorHandler(dependencies.logger));
  return app;
}
