import 'dotenv/config';
import { createServer } from 'node:http';
import pino from 'pino';
import { createApp } from './app';
import { loadConfig } from './config';
import { apiRoutes } from './http/api';
import { createDispatchQueue } from './dispatch/queue';
import { createDispatchService } from './dispatch/service';
import { createLocationStorage } from './locations/storage';
import { createClients } from './infrastructure/clients';
import { createTrackingRuntime } from './tracking/runtime';

async function main() {
  const config = loadConfig(process.env);
  const logger = pino({ level: config.LOG_LEVEL });
  const clients = createClients(config, logger);
  const locations = createLocationStorage(clients.redis, config.REDIS_NAMESPACE, {
    offlineAfterSeconds: config.RIDER_OFFLINE_THRESHOLD_SECONDS, searchRadiusKm: config.DISPATCH_SEARCH_RADIUS_KM,
  });
  const dispatch = createDispatchService(clients.postgres, locations, config);
  const queue = createDispatchQueue(clients.postgres, dispatch, config, logger, config.REDIS_NAMESPACE + ':jobs');
  const tracking = createTrackingRuntime(clients.postgres, clients.redis, locations, config, logger, config.REDIS_NAMESPACE);
  const api = apiRoutes(config, clients.postgres, clients.redis, logger, undefined, queue.scheduleDispatch, tracking);
  const server = createServer(createApp({ checks: clients.checks, logger, api }));
  clients.start();
  queue.start();
  tracking.start();

  let shuttingDown = false;
  function shutdown(exitCode: number) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    const deadline = setTimeout(() => {
      logger.error('Shutdown deadline exceeded');
      process.exit(1);
    }, 5000);
    const trackingClosed = tracking.close();
    const drain = setTimeout(() => server.closeAllConnections(), 3000);
    server.close(() => {
      clearTimeout(drain);
      void Promise.all([trackingClosed, queue.close()]).finally(() => clients.close()).catch(() => {
        logger.error('Dependency shutdown failed');
        process.exitCode = 1;
      }).finally(() => clearTimeout(deadline));
    });
  }

  server.on('error', error => {
    logger.error({ errorName: error.name }, 'HTTP server error');
    shutdown(1);
  });
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  server.listen(config.PORT, config.HOST, () => {
    logger.info({ host: config.HOST, port: config.PORT }, 'HTTP server listening');
  });
}

void main().catch(error => {
  pino().fatal({ message: error instanceof Error ? error.message : 'Unknown error' }, 'Startup failed');
  process.exitCode = 1;
});
