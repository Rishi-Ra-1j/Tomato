import { loadConfig } from '../src/config';

const environment = {
  DATABASE_URL: 'postgresql://localhost/test',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'fixture'.repeat(5),
};

test('keeps the local namespace and loopback defaults', () => {
  expect(loadConfig(environment)).toMatchObject({ HOST: '127.0.0.1', REDIS_NAMESPACE: 'tomato' });
});

test('production uses Render PORT and a disjoint namespace by default', () => {
  expect(loadConfig({ ...environment, NODE_ENV: 'production', PORT: '10000' }))
    .toMatchObject({ HOST: '0.0.0.0', PORT: 10000, REDIS_NAMESPACE: 'tomato-live-prod-v1' });
});

test('production rejects unrelated namespaces and the schema rejects Redis glob patterns', () => {
  expect(() => loadConfig({ ...environment, NODE_ENV: 'production', REDIS_NAMESPACE: 'hookforge' }))
    .toThrow('Invalid configuration for REDIS_NAMESPACE');
  expect(() => loadConfig({ ...environment, REDIS_NAMESPACE: 'tomato*' }))
    .toThrow('Invalid configuration for REDIS_NAMESPACE');
});
