const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yaml');

const { env } = require('./config/env');
const { checkDatabaseHealth } = require('./db/prisma');
const { logger } = require('./utils/logger');
const { apiRateLimiter } = require('./middleware/rateLimit.middleware');
const { notFoundHandler, errorHandler } = require('./middleware/error.middleware');

const authRoutes = require('./modules/auth/auth.routes');
const userRoutes = require('./modules/users/user.routes');
const orderRoutes = require('./modules/orders/order.routes');
const riderRoutes = require('./modules/riders/rider.routes');
const paymentRoutes = require('./modules/payments/payment.routes');
const supportRoutes = require('./modules/support/support.routes');
const evaluationRoutes = require('./modules/evaluation/evaluation.routes');

const app = express();

// Trust proxy when running behind Render/Railway/Nginx/Cloud Run load balancers
app.set('trust proxy', 1);

// Security headers (allow Swagger UI inline assets)
app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

app.use(
  cors({
    origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  })
);

// Lightweight structured request logging (skips bodies & sensitive headers)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    if (env.NODE_ENV !== 'test') {
      logger.info('http_request', {
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - start,
      });
    }
  });
  next();
});

// ---------------------------------------------------------------------------
// CRITICAL: Mount raw body parser for /api/payments/webhook BEFORE express.json()
// so HMAC-SHA256 verification hashes the exact raw wire bytes without breaking
// normal JSON parsing on all other routes.
// ---------------------------------------------------------------------------
app.use(
  '/api/payments/webhook',
  express.raw({ type: () => true, limit: '1mb' })
);

// Standard JSON & URL-encoded body parsing for all other routes
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Global rate limiter (skips /health, /health/db, /api/payments/webhook, /docs)
app.use(apiRateLimiter);

// Health-check endpoints
app.get('/health', (_req, res) => {
  res.status(200).json({
    success: true,
    service: 'tomato-live-backend',
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get('/health/db', async (_req, res) => {
  try {
    const db = await checkDatabaseHealth();
    res.status(200).json({
      success: true,
      service: 'tomato-live-backend',
      database: 'ok',
      latencyMs: db.latencyMs,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    logger.error('Database health check failed', { error: err.message });
    res.status(503).json({
      success: false,
      service: 'tomato-live-backend',
      database: 'unavailable',
      error: err.message,
    });
  }
});

// OpenAPI Documentation at /docs
const openApiPath = path.join(__dirname, '..', 'docs', 'openapi.yaml');
if (fs.existsSync(openApiPath)) {
  const openApiYaml = fs.readFileSync(openApiPath, 'utf8');
  const openApiSpec = YAML.parse(openApiYaml);

  app.get('/docs/openapi.yaml', (_req, res) => {
    res.type('text/yaml').send(openApiYaml);
  });
  app.get('/docs/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, { explorer: true }));
}

// Root discovery info
app.get('/', (_req, res) => {
  res.json({
    name: 'Tomato Live API',
    version: '1.0.0',
    docs: '/docs',
    health: '/health',
    dbHealth: '/health/db',
  });
});

// Domain API routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/riders', riderRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/eval', evaluationRoutes);

// 404 & global error handling
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = { app };
