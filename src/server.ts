import 'dotenv/config';
import { createServer } from 'node:http';
import pino from 'pino';
import { createApp } from './app';
import { loadConfig } from './config';
import { apiRoutes } from './http/api';
import { createClients } from './infrastructure/clients';

async function main() {
  const config = loadConfig(process.env);
  const logger = pino({ level: config.LOG_LEVEL });
  const clients = createClients(config, logger);
  const api = apiRoutes(config, clients.postgres, clients.redis, logger);
  const server = createServer(createApp({ checks: clients.checks, logger, api }));
  clients.start();

  let shuttingDown = false;
  function shutdown(exitCode: number) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    const deadline = setTimeout(() => {
      logger.error('Shutdown deadline exceeded');
      process.exit(1);
    }, 5000);
    const drain = setTimeout(() => server.closeAllConnections(), 3000);
    server.close(() => {
      clearTimeout(drain);
      void clients.close().catch(() => {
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
