FROM node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.server.json vite.config.ts components.json index.html ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN pnpm run build

# The legacy builder leaves this stage behind as a dangling image (400-650 MB per build). These labels let a build
# script remove exactly its own leftover: `docker images -q -f dangling=true -f label=quietus.build=<id>`. They stay
# on the build stages only (the runtime stage starts FROM node:22-slim), and dangling=true never matches a tagged image.
ARG QUIETUS_BUILD_ID=""
LABEL quietus.stage=builder quietus.build=$QUIETUS_BUILD_ID

# The packages the server runs on, from the same lockfile and without the build tools.
FROM node:22-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
ARG QUIETUS_BUILD_ID=""
LABEL quietus.stage=builder quietus.build=$QUIETUS_BUILD_ID

FROM node:22-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl zstd restic sqlite3 git openssl \
    && rm -rf /var/lib/apt/lists/*

# Install Docker CLI + Compose plugin for stack operations. 28 or newer: an older one leaves out the image descriptor,
# which repoDigestsOf (src/server/compose.ts) needs once a pull has moved a running image's tag.
COPY --from=docker:28-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:28-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

ENV NODE_ENV=production
ENV QUIETUS_PORT=8088
ENV QUIETUS_DATA_DIR=/data
ENV QUIETUS_STACKS_DIR=/stacks
ENV QUIETUS_BACKUPS_DIR=/backups

COPY --from=builder /app/package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

EXPOSE 8088
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8088/api/health || exit 1

CMD ["node", "dist/server/index.js"]
