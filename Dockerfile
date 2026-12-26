FROM node:22-alpine AS base

WORKDIR /app

# Install dependencies first for Docker layer caching
COPY package*.json ./
COPY prisma ./prisma/

# Install exact lockfile deps (keeps pinned Prisma CLI for `prisma migrate deploy`)
RUN npm ci && npx prisma generate

# Copy application source and documentation
COPY src ./src
COPY docs ./docs
COPY scripts ./scripts

ENV NODE_ENV=production
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Apply pending migrations then start server
CMD ["sh", "-c", "npx prisma migrate deploy && node src/server.js"]
