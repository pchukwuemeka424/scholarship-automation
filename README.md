# ScholarPilot AI

Your autonomous global funding assistant. A researcher uploads one CV; ScholarPilot extracts and confirms their
academic profile, discovers and verifies funding worldwide, assesses eligibility against the official criteria,
prepares traceable application documents, and monitors deadlines, correspondence and outcomes — with the user
approving every legal declaration and submission.

## Architecture

| Component | Location | Role |
| --- | --- | --- |
| Web app | `apps/web` | Next.js 16 (React 19, TanStack Query, Tailwind). 12 sections: Dashboard, Profile, CV Intelligence, Opportunities, Research, Strategy, Applications, Deadlines, Communications, Outcomes, AI Activity, Settings. |
| API | `apps/api` (`dist/main.js`) | NestJS REST API under `/api/v1`, cookie sessions with CSRF, TOTP MFA, live activity over SSE. |
| Worker | `apps/api` (`dist/worker.js`) | Executes queued agent tasks (BullMQ) and the daily/weekly/monthly schedules. |
| CV parser | `services/cv-parser` | FastAPI + PyMuPDF/python-docx (+ Tesseract OCR) text and section extraction. |
| Data | MongoDB, Redis | MongoDB holds all state, versions and the audit trail. Redis carries queues and activity pub/sub. |
| Files | local disk or Cloudflare R2 | CVs and generated documents, AES-256-GCM encrypted before storage. |

All AI work runs through the orchestrator as named agents (CV intelligence, gap analysis, CV improvement, funding
discovery, verification, enrichment, eligibility, research matching, funding strategy, application preparation,
quality review, submission, tracking, deadline monitoring, communication, outcomes, awards). Every agent declares
the profile data scopes it needs; the permission gateway refuses access the user has not granted and logs the
denial. Agent runs, retries and failures are visible in the AI Activity Centre, where automation can be paused.

Funding sources: Grants.gov, UKRI Funding Finder, EURAXESS, curated official scholarship pages, and StudyQA
(licensed; needs credentials). Opportunities are only shown as verified after being checked against the funder's
official page.

> Temporal is not used. Durable workflows are implemented with BullMQ jobs plus the `workflow_executions` and
> `agent_tasks` collections; the worker re-queues stale tasks on start and every five minutes.

## Local development

Requirements: Node 26, pnpm 11, Python 3.12, Docker (for MongoDB and Redis).

```bash
pnpm install
cp .env.example .env            # set JWT_SECRET and DATA_ENCRYPTION_KEY; see comments
# Private MongoDB/Redis on non-default ports so they never clash with other local projects
docker run -d --name sp-mongo -p 27030:27017 mongo:8
docker run -d --name sp-redis -p 6390:6379 redis:8-alpine
# in .env: MONGODB_URI=mongodb://127.0.0.1:27030/scholarpilot  REDIS_URL=redis://127.0.0.1:6390

# CV parser
cd services/cv-parser && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8011

# API and worker (from apps/api)
pnpm build && node dist/main.js         # :4000
node dist/worker.js

# Web (from apps/web)
pnpm dev                                # http://127.0.0.1:3100, proxies /api/v1 to API_ORIGIN (default :4000)
```

Operations CLI (from `apps/api`, after `pnpm build`): `node dist/cli.js sources | discover | verify | assess-all | schedule | make-admin <email>`.

## Tests

```bash
pnpm --filter @scholarpilot/api test     # unit + integration (in-memory MongoDB, real HTTP stack)
cd services/cv-parser && .venv/bin/python -m pytest -q
BASE_URL=http://127.0.0.1:3100 node scripts/smoke.mjs   # end-to-end smoke test against a running stack
```

The API suite covers the eligibility engine, CV extraction and citation parsing, document quality and
traceability checks, portal field mapping, funding strategy, decision detection, and security: prompt-injection
fencing, SSRF guards, encryption and token forgery, TOTP, CSRF, account lockout, rate limiting, NoSQL injection,
cross-user access, the AI permission gateway, malicious uploads and encryption at rest.

`scripts/smoke.sh <cv>` and `scripts/smoke-submission.sh` exercise CV processing and the browser submission agent
against a running API.

## Production

`docker compose up -d --build` runs the full stack behind Nginx. See [docs/operations.md](docs/operations.md) for
configuration, TLS, scaling, monitoring, backups and recovery, and the integrations that need credentials.
