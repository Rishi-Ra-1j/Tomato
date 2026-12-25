import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';

function buildApp(postgres = jest.fn(async () => {}), redis = jest.fn(async () => {})) {
  return createApp({ logger: pino({ level: 'silent' }), checks: { postgres, redis } });
}

test('liveness is independent of dependencies', async () => {
  const postgres = jest.fn(async () => { throw new Error('offline'); });
  await request(buildApp(postgres)).get('/health').expect(200, { status: 'ok' });
  expect(postgres).not.toHaveBeenCalled();
});

test('readiness checks both dependencies', async () => {
  const postgres = jest.fn(async () => {});
  const redis = jest.fn(async () => {});
  await request(buildApp(postgres, redis)).get('/ready').expect(200, { status: 'ready' });
  expect(postgres).toHaveBeenCalledTimes(1);
  expect(redis).toHaveBeenCalledTimes(1);
});

test('readiness returns a consistent error without leaking dependency details', async () => {
  const redis = jest.fn(async () => { throw new Error('connection details'); });
  await request(buildApp(undefined, redis)).get('/ready').expect(503, {
    error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'A required dependency is unavailable' },
  });
});

test('OpenAPI is available and unknown routes return the error envelope', async () => {
  const app = buildApp();
  await request(app).get('/docs/').expect(200).expect('Content-Type', /html/);
  const response = await request(app).get('/docs/openapi.json').expect(200);
  expect(response.body.paths).toHaveProperty('/health');
  await request(app).get('/unknown').expect(404, {
    error: { code: 'NOT_FOUND', message: 'Resource not found' },
  });
});

test('malformed webhook JSON uses the error envelope before routing', async () => {
  await request(buildApp()).post('/api/payments/webhook')
    .set('Content-Type', 'application/json').send('{').expect(400, {
      error: { code: 'INVALID_BODY', message: 'Invalid JSON request body' },
    });
});
