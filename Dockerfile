# syntax=docker/dockerfile:1

# Base: Node LTS plus OpenSSL, which Prisma's migration engine needs
# (`prisma migrate deploy` runs inside this image as the host's pre-deploy command).
FROM node:24.22.3-bookworm-slim AS base
RUN apt-get update -y \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Every dependency, to build with.
FROM base AS deps
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --non-interactive

# Generate the Prisma client (src/generated is gitignored) and compile to dist/.
FROM deps AS build
COPY . .
RUN npx prisma generate && yarn build

# Production dependencies only. The Prisma CLI is one, for migrations.
FROM base AS prod-deps
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --non-interactive --production \
  && yarn cache clean

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
# The logo every email carries inline (src/utils/mailer.ts).
COPY --chown=node:node assets ./assets
USER node
# The host sets PORT (Render: 10000); src/config.ts reads it.
ENV PORT=10000
EXPOSE 10000
CMD ["node", "dist/server.js"]
