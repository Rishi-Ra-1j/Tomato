import { Router } from 'express';

export type ReadinessChecks = {
  postgres: () => Promise<unknown>;
  redis: () => Promise<unknown>;
};

export function healthRoutes(checks: ReadinessChecks) {
  const router = Router();

  router.get('/health', (_request, response) => {
    response.json({ status: 'ok' });
  });

  router.get('/ready', async (_request, response) => {
    const readiness = Promise.all([
      Promise.resolve().then(checks.postgres),
      Promise.resolve().then(checks.redis),
    ]).then(() => true, () => false);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 2000);
    });
    const ready = await Promise.race([readiness, timeout]);
    clearTimeout(timer);
    if (!ready) {
      response.status(503).json({
        error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'A required dependency is unavailable' },
      });
      return;
    }
    response.json({ status: 'ready' });
  });

  return router;
}
