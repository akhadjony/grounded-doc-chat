# syntax=docker/dockerfile:1.7
# One image, two processes: `node dist/server.js` (API) and `node dist/worker.js` (workers).

FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV NODE_ENV=production

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
# onnxruntime-node ships native binaries for every OS and CPU (~290 MB). Keep only this one.
RUN ARCH="$(node -p process.arch)" \
  && find node_modules/onnxruntime-node/bin -mindepth 2 -maxdepth 2 -type d ! -name linux -exec rm -rf {} + \
  && find node_modules/onnxruntime-node/bin/*/linux -mindepth 1 -maxdepth 1 -type d ! -name "$ARCH" -exec rm -rf {} +

FROM base AS runtime
ENV MODEL_CACHE_DIR=/app/.cache/models
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
# Bake the default local embedding model into the image: containers start without network access
# and the first document does not wait for a download.
ARG EMBEDDINGS_MODEL=Xenova/bge-small-en-v1.5
RUN EMBEDDINGS_PROVIDER=local EMBEDDINGS_MODEL="$EMBEDDINGS_MODEL" LOG_LEVEL=warn node dist/download-model.js \
  && chown -R node:node /app/.cache
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
