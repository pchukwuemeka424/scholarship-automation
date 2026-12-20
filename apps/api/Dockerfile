# Build context: repository root.  docker build -f apps/api/Dockerfile .
# The same image runs the API (default) and the background worker (`node dist/worker.js`).
FROM node:26-slim AS base
RUN npm install -g pnpm@11.5.1
ENV MONGOMS_DISABLE_POSTINSTALL=1 CI=true
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @scholarpilot/api
COPY apps/api apps/api
RUN pnpm --filter @scholarpilot/api build \
 && pnpm --filter @scholarpilot/api deploy --prod --legacy /out \
 && rm -rf /out/src /out/test /out/dist && cp -r apps/api/dist /out/dist

FROM node:26-slim AS runtime
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright STORAGE_LOCAL_DIR=/data/storage
WORKDIR /app
COPY --from=build /out ./
# Chromium for the browser submission agent (human-checkpointed portal filling).
RUN node node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -r -u 10001 -m app \
 && mkdir -p /data/storage && chown -R app /data
USER app
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/v1/health').then(r=>r.json()).then(b=>process.exit(b.status==='ok'?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
