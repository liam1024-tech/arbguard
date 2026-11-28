# ArbGuard: dashboard + API + agent on ONE port. HSK Chain TESTNET only (chain id 133).
# Configure only via environment variables (see .env.example and docs/DEPLOY.md).
# Safe defaults: mock DEMO controller, dry-run, no private key, ARBGUARD_LIVE off.

ARG NODE_IMAGE=node:24-slim

# ---------- build: compile TypeScript server + bundle the dashboard ----------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
RUN npx tsc -p tsconfig.build.json --outDir dist \
 && npm run web:build

# ---------- production dependencies only ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---------- runtime ----------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    ARBGUARD_HOST=0.0.0.0 \
    ARBGUARD_PORT=8787 \
    ARBGUARD_CONTROLLER=mock \
    ARBGUARD_WEB_DIR=/app/web/dist \
    ARBGUARD_DATA_DIR=/app/data \
    MOCK_SPREAD_LOG=/app/data/spread-log.jsonl
WORKDIR /app
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/web/dist ./web/dist
COPY --chown=root:root package.json ./
# Code is root-owned and read-only for the app user; only /app/data (the volume) is writable.
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME ["/app/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.ARBGUARD_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/src/server/cli.js"]
