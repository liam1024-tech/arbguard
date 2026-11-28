# ArbGuard — dashboard + agent server (HSK Chain TESTNET only, chain id 133)
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run web:build
ENV ARBGUARD_HOST=0.0.0.0 ARBGUARD_PORT=8787
EXPOSE 8787
# Default: real agent in dry-run (live quotes + decision trail, no trading).
# Set ARBGUARD_LIVE=1 only with a funded throwaway testnet wallet.
CMD ["npm", "run", "server"]
