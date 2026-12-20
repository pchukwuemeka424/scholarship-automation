# Operations guide

## 1. Deploy with Docker Compose

```bash
cp .env.example .env
# Required:
#   JWT_SECRET           openssl rand -base64 48
#   DATA_ENCRYPTION_KEY  openssl rand -hex 32   (store a copy in your secrets manager; see §5)
#   MONGO_ROOT_PASSWORD, REDIS_PASSWORD
#   APP_ORIGIN           public https URL, e.g. https://app.example.org
#   COOKIE_SECURE=true
docker compose up -d --build
docker compose ps
BASE_URL=http://127.0.0.1:8080 node scripts/smoke.mjs
docker compose exec api node dist/cli.js make-admin you@example.org   # after registering in the UI
```

Services: `nginx` (the only published port, `HTTP_PORT`, default 8080), `web`, `api`, `worker`, `cv-parser`,
`mongo`, `redis`, `clamav`. Uploaded and generated files live in the `storage` volume shared by `api` and `worker`.

ClamAV downloads its signature database on first start (several minutes). Because scanning fails closed, CV uploads
return 503 until `docker compose ps clamav` reports healthy. To run without ClamAV, remove the service and set
`CLAMAV_HOST=` in the compose environment; uploads then rely on the built-in structural checks only.

### TLS

Nginx listens on plain HTTP inside the host. Terminate TLS in front of it (cloud load balancer, Cloudflare, Caddy,
or certbot with an extra Nginx server block) and forward `X-Forwarded-Proto: https`. Never expose the `api`
container directly: it trusts exactly one proxy hop for client IPs (rate limiting, audit logs), and Nginx overwrites
`X-Forwarded-For` so clients cannot spoof it. Set `COOKIE_SECURE=true` once HTTPS is in place.

### Upgrades

```bash
scripts/backup.sh
git pull
docker compose up -d --build
BASE_URL=... node scripts/smoke.mjs
```

Schema changes are additive and indexes are created on API start; no manual migration step is needed.

### Scaling

- `docker compose up -d --scale worker=3` — BullMQ guarantees each job runs once; schedules are registered as
  idempotent job schedulers, so multiple workers do not duplicate the daily/weekly/monthly runs.
- `WORKER_CONCURRENCY` controls parallel agent tasks per worker. The browser submission agent launches Chromium,
  so size worker memory accordingly (about 500 MB per concurrent submission).
- The API is stateless (sessions are in MongoDB) and can be scaled behind Nginx by adding upstream servers.
- For multiple hosts, switch `STORAGE_DRIVER=r2` so all instances share file storage.

## 2. Integrations and credentials

The platform runs without any of these; each missing credential disables one capability, and the UI states the
limitation instead of simulating results.

| Variable(s) | Enables | Without it |
| --- | --- | --- |
| `OPENAI_API_KEY` | AI CV extraction, semantic eligibility review, matching embeddings, document and answer drafting, proposal generation, email drafts | Rule-based CV extraction (low confidence, user confirms every field); drafting features report "AI not configured" |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` with `STORAGE_DRIVER=r2` | Cloudflare R2 object storage | Encrypted local storage in the `storage` volume |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Email notifications and digests; sending user-approved emails to funders and supervisors | In-app notifications only; approved email drafts can be copied and sent by the user |
| `CLAMAV_HOST` | Antivirus scanning of uploads | Structural checks only (scripts, macros, embedded objects, zip bombs) |
| `STUDYQA_API_KEY`, `STUDYQA_API_URL` | Licensed StudyQA opportunity feed | Source shown as "credentials required" in source health |
| `OPENALEX_MAILTO` (`OPENALEX_API_KEY`) | OpenAlex polite pool / higher limits for supervisor and research matching | Anonymous OpenAlex access (lower rate limits) |
| `SUBMISSION_ALLOWED_DOMAINS` | Browser-assisted portal filling on the listed domains (user approves, sensitive fields and declarations are always left to the user) | Guided submission: step-by-step instructions and mapped answers for the user to enter |

Grants.gov, UKRI Funding Finder, EURAXESS and the curated official pages need no credentials. Connectors honour
`robots.txt`, rate-limit per host and identify themselves with `CONNECTOR_USER_AGENT`.

## 3. Monitoring

- Health: `GET /api/v1/health` (MongoDB connectivity) — used by the container health checks.
- AI Activity Centre (`/activity`): live agent runs, failures with retry, pause/resume automation.
- Admin users can review schedules at `GET /api/v1/admin/schedules` and run a cadence with
  `docker compose exec api node dist/cli.js schedule daily`.
- Source health: `docker compose exec api node dist/cli.js sources` — connectors that fail repeatedly are marked
  degraded/broken and skipped until they recover.
- Logs: `docker compose logs -f api worker`. Nginx access logs go to stdout.
- The audit trail (`audit_logs` collection; per-user view in Settings → Your data) records authentication, consent
  and permission changes, AI access denials, document approvals and submissions.

## 4. Backups

```bash
scripts/backup.sh          # writes backups/mongo-<stamp>.archive.gz, storage-<stamp>.tgz, SHA256SUMS-<stamp>
```

- Schedule it daily (cron or a systemd timer) and copy the files off the host, e.g. `rclone copy backups remote:scholarpilot-backups`.
- Local copies older than `BACKUP_RETENTION_DAYS` (default 14) are pruned.
- Redis is intentionally not backed up: every queued task is also recorded in MongoDB and re-queued by the worker.
- Stored files are encrypted with `DATA_ENCRYPTION_KEY`. Keep that key in a secrets manager, **separately** from the
  backups: a backup without the key cannot restore CVs or MFA secrets, and the key without the backup exposes nothing.

## 5. Recovery

### Restore from backup

```bash
scripts/restore.sh backups/mongo-<stamp>.archive.gz backups/storage-<stamp>.tgz
```

The script verifies checksums, asks for confirmation, stops the application services, restores MongoDB
(`--drop`, ScholarPilot database only) and the storage volume, restarts, and prints the smoke-test command.
The `.env` must contain the `DATA_ENCRYPTION_KEY` that was active when the backup was taken.

### Common incidents

| Symptom | Action |
| --- | --- |
| CV stuck in processing | `docker compose logs cv-parser worker`. Failed jobs are marked failed after the final retry and the user can re-upload. |
| Uploads return 503 | ClamAV not ready or down: `docker compose ps clamav`, `docker compose restart clamav`. |
| Agent tasks not running | Check `worker` is up and Redis healthy; tasks left in `running` are re-queued automatically within five minutes of the worker restarting. |
| A funding source keeps failing | `node dist/cli.js sources`; the portal may have changed layout. Other sources are unaffected. |
| Suspected credential leak | Rotate `JWT_SECRET` (signs out every user). Rotating `DATA_ENCRYPTION_KEY` requires re-encrypting stored data: do not change it on a live system without a migration. |
| Lost host | Provision a new host, restore `.env` (including the original `DATA_ENCRYPTION_KEY`), `docker compose up -d mongo redis`, run `scripts/restore.sh`, then `docker compose up -d`. |

Recovery objectives with daily backups: RPO 24 hours, RTO under one hour for a single-host deployment.

## 6. Local port map (development)

| Service | Port |
| --- | --- |
| Web (Next dev) | 3100 |
| API | 4000 |
| CV parser | 127.0.0.1:8011 |
| MongoDB (`sp-mongo`) | 27030 |
| Redis (`sp-redis`) | 6390 |
| Compose stack (Nginx) | 8080 |
