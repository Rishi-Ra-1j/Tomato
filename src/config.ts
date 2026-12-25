import { z } from 'zod';

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  DATABASE_URL: z.string().url().regex(/^postgres(?:ql)?:\/\//),
  REDIS_URL: z.string().url().regex(/^rediss?:\/\//),
  EVAL_ACTORS_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  DISPATCH_RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
});

export function loadConfig(environment: NodeJS.ProcessEnv) {
  const result = environmentSchema.safeParse(environment);
  if (!result.success) {
    const invalidKeys = result.error.issues.map(issue => issue.path.join('.'));
    throw new Error(`Invalid configuration for ${[...new Set(invalidKeys)].join(', ')}`);
  }
  return result.data;
}

export type Config = ReturnType<typeof loadConfig>;
