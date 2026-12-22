FROM node:26.15.0-bookworm-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS migrate
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node prisma/ ./prisma/
RUN npm ci --no-fund --no-audit
CMD ["npm", "run", "db:deploy"]

FROM migrate AS build
COPY --chown=node:node . .
ENV GM_SCHEDULER_BUILD_COUNTER=/var/cache/gm-scheduler/build-counter
RUN --mount=type=cache,target=/var/cache/gm-scheduler,id=gm-scheduler-build-counter,uid=1000,gid=1000,sharing=locked \
    npm run build && npm prune --omit=dev --ignore-scripts --no-fund --no-audit

FROM base AS runtime
ENV NODE_ENV=production PORT=3000
COPY --from=build /app/package.json /app/LICENSE ./
COPY --from=build /app/node_modules ./node_modules/
COPY --from=migrate /app/node_modules/.prisma/ ./node_modules/.prisma/
COPY --from=build /app/server/ ./server/
COPY --from=build /app/dist/ ./dist/
USER node
EXPOSE 3000
CMD ["node", "server/index.js"]
