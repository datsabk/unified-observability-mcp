# syntax=docker/dockerfile:1.7
# Unified Observability MCP orchestrator (also contains the stdio bridge and the demo server).

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS build
# Toolchain for better-sqlite3 when no prebuilt binary matches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev && npm cache clean --force

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    CONFIG_PATH=/app/config.yaml \
    DATA_DIR=/data \
    HOME=/tmp
WORKDIR /app
# Application files are owned by root and read-only for the runtime user.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json config.yaml LICENSE ./
RUN mkdir -p /data && chown 1000:1000 /data
# "node" user from the base image.
USER 1000:1000
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "dist/index.js"]
