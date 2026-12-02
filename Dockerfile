# SBE application image.
#
# Used for staging/production and for running the test suite on Linux, which is
# what production runs. Day-to-day development happens on the Windows host under
# Shopify CLI, not in this image (DECISIONS D-012).
#
# Node 26 (DECISIONS D-018).

FROM node:26-slim

ENV NODE_ENV=production

WORKDIR /app

# Dependencies first, so a source-only change does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Never run as root.
USER node

# Overridden by docker-compose: the same image serves both web and worker.
CMD ["node", "src/server.js"]
