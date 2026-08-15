FROM node:22-bookworm-slim

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    CHROME_PATH=/usr/bin/chromium

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-liberation tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps --include=dev

COPY apps/dashboard/package.json apps/dashboard/package-lock.json ./apps/dashboard/
RUN npm ci --prefix apps/dashboard --include=dev

COPY --chown=node:node . .
RUN npm run build:api && npm run build:dashboard

ENV NODE_ENV=production

RUN mkdir -p /app/data/assets /app/data/receipts /app/data/sessions /app/.node-persist/storage \
    && chown -R node:node /app/data /app/.node-persist

USER node
EXPOSE 3000 8787
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/start-production.mjs"]
