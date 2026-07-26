# Stage 1: Build all packages
FROM node:22-slim AS builder

WORKDIR /app

# Copy package manifests for dependency installation
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

# Install all dependencies (including dev for build)
RUN npm ci

# Copy source code
COPY tsconfig.base.json ./
COPY packages/shared/ packages/shared/
COPY packages/server/ packages/server/
COPY packages/web/ packages/web/

# Build all packages in order: shared -> server -> web
RUN npm run build

# Stage 2: Production image
FROM node:22-slim AS production

WORKDIR /app

# Copy package manifests
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

# Install production dependencies only
RUN npm ci --omit=dev

# Copy built artifacts from builder stage
COPY --from=builder /app/packages/shared/dist/ packages/shared/dist/
COPY --from=builder /app/packages/server/dist/ packages/server/dist/
COPY --from=builder /app/packages/web/dist/ packages/web/dist/

# Set static file directory for the server
ENV STATIC_DIR=/app/packages/web/dist
ENV PORT=3001
ENV NODE_ENV=production

EXPOSE 3001

CMD ["node", "packages/server/dist/index.js"]
