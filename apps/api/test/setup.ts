import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Explicit values so the developer's .env (loaded by bootstrap for unset vars) never leaks into tests.
Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
  DATA_ENCRYPTION_KEY: 'a'.repeat(64),
  QUEUE_ENABLED: 'false',
  COOKIE_SECURE: 'false',
  OPENAI_API_KEY: '',
  OPENROUTER_API_KEY: '',
  SMTP_HOST: '',
  CLAMAV_HOST: '',
  STUDYQA_API_KEY: '',
  CV_PARSER_URL: 'http://127.0.0.1:9',
  STORAGE_DRIVER: 'local',
  STORAGE_LOCAL_DIR: mkdtempSync(join(tmpdir(), 'sp-test-')),
  SUBMISSION_ALLOWED_DOMAINS: 'portal.example.org',
  RATE_LIMIT_PER_MINUTE: '100000',
  APP_ORIGIN: 'http://localhost:3100',
});
