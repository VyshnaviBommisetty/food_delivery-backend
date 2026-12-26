const http = require('http');
const { app } = require('./app');
const { env } = require('./config/env');
const { checkDatabaseHealth, disconnectDatabase } = require('./db/prisma');
const { logger } = require('./utils/logger');
const { attachTrackingGateway } = require('./modules/tracking/tracking.gateway');
const { startDispatchWorker, stopDispatchWorker } = require('./modules/dispatch/dispatch.worker');

let server;
let io;
let shuttingDown = false;

async function startServer() {
  await checkDatabaseHealth();
  logger.info('Connected to PostgreSQL database');

  server = http.createServer(app);
  io = attachTrackingGateway(server);

  server.listen(env.PORT, '0.0.0.0', () => {
    logger.info('Tomato Live server listening', {
      port: env.PORT,
      env: env.NODE_ENV,
      evalMode: env.EVAL_MODE,
      dispatchWorkerEnabled: env.DISPATCH_WORKER_ENABLED,
      docsUrl: `http://localhost:${env.PORT}/docs`,
    });
  });

  if (env.DISPATCH_WORKER_ENABLED) {
    startDispatchWorker();
  }
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Graceful shutdown initiated', { signal });

  const forceExitTimer = setTimeout(() => {
    logger.error('Forced exit after shutdown timeout');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    await stopDispatchWorker();
    if (io) {
      await new Promise((resolve) => io.close(resolve));
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await disconnectDatabase();
    logger.info('Graceful shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error('Error during shutdown', { error: err.message });
    process.exit(1);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
  });
});

startServer().catch((err) => {
  logger.error('Failed to start server', { error: err.message });
  process.exit(1);
});
