import { z } from 'zod';

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  DATABASE_URL: z.string().url().regex(/^postgres(?:ql)?:\/\//),
  REDIS_URL: z.string().url().regex(/^rediss?:\/\//),
  REDIS_NAMESPACE: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  JWT_SECRET: z.string().refine(value => value.trim().length >= 32),
  JWT_TTL_SECONDS: z.coerce.number().int().min(1).max(2147483647).default(86400),
  PAYMENT_WEBHOOK_SECRET: z.string().refine(value => value.trim().length > 0).optional().or(z.literal('').transform(() => undefined)),
  PAYMENT_SIGNATURE_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(86400).default(300),
  EVAL_MAX_ACTORS: z.coerce.number().int().min(1).max(5000).default(1000),
  EVAL_MAX_RIDER_CAPACITY: z.coerce.number().int().min(1).max(2147483647).default(20),
  DEMO_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EVAL_ACTORS_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  RIDER_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().positive().max(86400).default(60),
  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().finite().positive().default(5),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  DISPATCH_OFFER_DURATION_MS: z.coerce.number().int().positive().max(86400000).default(30000),
  DISPATCH_RETRY_DELAY_MS: z.coerce.number().int().positive().max(86400000).default(5000),
  DISPATCH_RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  TRACKING_HEARTBEAT_MS: z.coerce.number().int().positive().max(2147483647).default(15000),
  TRACKING_REFRESH_MS: z.coerce.number().int().positive().max(2147483647).default(5000),
  TRACKING_ROAD_MULTIPLIER: z.coerce.number().finite().positive().max(100).default(1.3),
  TRACKING_AVERAGE_SPEED_KMH: z.coerce.number().finite().min(0.1).max(200).default(20),
  GEMINI_API_KEY: z.string().trim().optional().transform(value => value || undefined),
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().max(60000).default(15000),
  AI_MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(3).default(3),
  DELAY_PAYMENT_PENDING_SECONDS: z.coerce.number().int().positive().max(86400).default(300),
  DELAY_RESTAURANT_SECONDS: z.coerce.number().int().positive().max(86400).default(1800),
  DELAY_RIDER_UNAVAILABLE_SECONDS: z.coerce.number().int().positive().max(86400).default(60),
  DELAY_PICKUP_SECONDS: z.coerce.number().int().positive().max(86400).default(600),
  DELAY_DELIVERY_SECONDS: z.coerce.number().int().positive().max(86400).default(300),
}).superRefine((config, context) => {
  if (config.NODE_ENV === 'production' && config.REDIS_NAMESPACE
    && !/^tomato-live(?:-|$)/.test(config.REDIS_NAMESPACE)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['REDIS_NAMESPACE'], message: 'Use a Tomato Live namespace' });
  }
}).transform(config => ({
  ...config,
  HOST: config.HOST ?? (config.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  REDIS_NAMESPACE: config.REDIS_NAMESPACE ?? (config.NODE_ENV === 'production' ? 'tomato-live-prod-v1' : 'tomato'),
}));

export function loadConfig(environment: NodeJS.ProcessEnv) {
  const result = environmentSchema.safeParse(environment);
  if (!result.success) {
    const invalidKeys = result.error.issues.map(issue => issue.path.join('.'));
    throw new Error(`Invalid configuration for ${[...new Set(invalidKeys)].join(', ')}`);
  }
  return result.data;
}

export type Config = ReturnType<typeof loadConfig>;
