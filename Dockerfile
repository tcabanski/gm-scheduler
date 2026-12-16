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
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-fund --no-audit

FROM base AS runtime
ENV NODE_ENV=production PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules/
COPY --from=migrate /app/node_modules/.prisma/ ./node_modules/.prisma/
COPY --from=build /app/server/ ./server/
COPY --from=build /app/dist/ ./dist/
USER node
EXPOSE 3000
CMD ["node", "server/index.js"]
