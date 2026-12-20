import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  APP_ORIGIN: z.string().default('http://localhost:3000'),
  MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/scholarpilot'),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  QUEUE_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  SCHEDULE_TIMEZONE: z.string().default('UTC'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().default(12),
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'DATA_ENCRYPTION_KEY must be 32 bytes hex (64 chars)'),
  COOKIE_SECURE: bool,

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_BASE_URL: z.string().default('https://openrouter.ai/api/v1'),
  OPENROUTER_MODEL: z.string().default('openai/gpt-4.1-mini'),
  OPENROUTER_EMBEDDING_MODEL: z.string().default('openai/text-embedding-3-small'),

  CV_PARSER_URL: z.string().default('http://127.0.0.1:8011'),
  CV_MAX_BYTES: z.coerce.number().default(5 * 1024 * 1024),
  CV_RETENTION_DAYS: z.coerce.number().default(365),
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().default(3310),

  STORAGE_DRIVER: z.enum(['local', 'r2']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./.storage'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().default('ScholarPilot <no-reply@scholarpilot.local>'),

  OPENALEX_API_KEY: z.string().optional(),
  OPENALEX_MAILTO: z.string().optional(),
  CORDIS_API_KEY: z.string().optional(),
  STUDYQA_API_KEY: z.string().optional(),
  STUDYQA_API_URL: z.string().optional(),
  ORCID_CLIENT_ID: z.string().optional(),
  ORCID_CLIENT_SECRET: z.string().optional(),
  CONNECTOR_USER_AGENT: z
    .string()
    .default('ScholarPilotBot/1.0 (+https://scholarpilot.ai/bot; funding discovery)'),

  SUBMISSION_ALLOWED_DOMAINS: z.string().default(''),
  PLAYWRIGHT_HEADLESS: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),

  SCHEDULE_AUTOPILOT_CRON: z.string().default('0 */6 * * *'),
  AUTOPILOT_MAX_APPS_PER_RUN: z.coerce.number().int().min(1).max(10).default(3),
  AUTOPILOT_MIN_RELEVANCE: z.coerce.number().min(0).max(100).default(60),
  AUTOPILOT_MIN_TOPIC_FIT: z.coerce.number().min(0).max(1).default(0.5),
  AUTOPILOT_ENRICH_PER_RUN: z.coerce.number().int().min(0).max(200).default(15),
  SCHEDULE_DAILY_CRON: z.string().default('0 3 * * *'),
  SCHEDULE_WEEKLY_CRON: z.string().default('0 4 * * 1'),
  SCHEDULE_MONTHLY_CRON: z.string().default('0 5 1 * *'),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().default(120),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = EnvSchema.safeParse(process.env);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid environment configuration:\n${issues}`);
    }
    cached = parsed.data;
  }
  return cached;
}

export function resetEnvCache() {
  cached = undefined;
}
