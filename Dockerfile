# Multi-stage production Dockerfile
FROM node:22-slim AS base

# Install only what's needed for better-sqlite3 native build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy root package files and install (triggers postinstall which installs backend deps)
COPY package.json ./
COPY backend/package.json ./backend/
RUN npm install --omit=dev

# Copy all source code (backend + frontend)
COPY . .

# Create data directory for SQLite persistence
RUN mkdir -p /data && chown -R node:node /data /app

USER node

EXPOSE 4000

ENV PORT=4000
ENV NODE_ENV=production
ENV DB_PATH=/data/attendance.db

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4000/api/health', r => process.exit(r.statusCode===200?0:1))"

CMD ["node", "backend/src/server.js"]
