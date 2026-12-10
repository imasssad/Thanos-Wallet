FROM node:20-alpine AS base
WORKDIR /app

# Install dependencies
FROM base AS deps
# argon2 is a native module and this base image has no toolchain, so
# node-gyp fell over on "Could not find any Python installation to use" and
# the image could not be built at all — which is how production ended up
# running an API image from 2026-10-04. Build deps go in the deps stage
# only; the runner copies the compiled node_modules and carries none of it.
RUN apk add --no-cache python3 make g++
COPY services/api/package.json ./
RUN npm install --production=false

# Build
FROM deps AS build
COPY services/api/src ./src
COPY services/api/tsconfig.json ./
RUN npm run build

# Production image
FROM base AS runner
ENV NODE_ENV=production
# argon2's .node binary links libstdc++, which the slim base does not carry.
RUN apk add --no-cache libstdc++
COPY --from=deps  /app/node_modules ./node_modules
COPY --from=build /app/dist         ./dist

EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=5s --retries=3 \
  CMD wget -qO- http://localhost:4000/health || exit 1

CMD ["node", "dist/server.js"]
