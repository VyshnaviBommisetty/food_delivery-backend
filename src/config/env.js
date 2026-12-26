const dotenv = require('dotenv');
const { z } = require('zod');

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.string().default('*'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  ADMIN_PROVISION_KEY: z.string().optional().default(''),
  WEBHOOK_SECRET: z.string().min(1, 'WEBHOOK_SECRET is required'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().max(100).default(15),
  DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(10000).default(500),
  DISPATCH_WORKER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  EVAL_MODE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  REDIS_URL: z.string().optional().default(''),
  AI_API_KEY: z.string().optional().default(''),
  AI_MODEL: z.string().default('gpt-4o-mini'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const env = parsed.data;

module.exports = { env };
