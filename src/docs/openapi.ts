export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '0.1.0' },
  paths: {
    '/health': {
      get: {
        summary: 'Process liveness',
        responses: { '200': { description: 'Process is alive' } },
      },
    },
    '/ready': {
      get: {
        summary: 'PostgreSQL and Redis readiness',
        responses: {
          '200': { description: 'Dependencies are reachable' },
          '503': { description: 'A dependency is unavailable' },
        },
      },
    },
  },
};
