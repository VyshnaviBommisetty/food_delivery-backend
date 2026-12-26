const { Prisma } = require('@prisma/client');
const { ZodError } = require('zod');
const { ApiError } = require('../utils/ApiError');
const { logger } = require('../utils/logger');
const { env } = require('../config/env');

function notFoundHandler(req, _res, next) {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`, 'ROUTE_NOT_FOUND'));
}

function errorHandler(err, req, res, _next) {
  // Handle malformed JSON bodies from express.json()
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      message: 'Malformed JSON in request body',
      code: 'INVALID_JSON',
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      code: 'VALIDATION_ERROR',
      errors: err.flatten(),
    });
  }

  if (err instanceof ApiError) {
    const payload = {
      success: false,
      message: err.message,
      code: err.code || undefined,
    };
    if (err.errors) {
      payload.errors = err.errors;
    }
    return res.status(err.statusCode).json(payload);
  }

  // Handle Prisma known request errors cleanly
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      return res.status(409).json({
        success: false,
        message: 'A record with this unique value already exists',
        code: 'UNIQUE_CONSTRAINT_VIOLATION',
      });
    }
    if (err.code === 'P2025') {
      return res.status(404).json({
        success: false,
        message: 'Requested record was not found',
        code: 'RECORD_NOT_FOUND',
      });
    }
    if (err.code === 'P2003') {
      return res.status(400).json({
        success: false,
        message: 'Referenced record does not exist',
        code: 'FOREIGN_KEY_VIOLATION',
      });
    }
    if (err.code === 'P2034') {
      return res.status(409).json({
        success: false,
        message: 'Concurrent update conflict; please retry',
        code: 'TRANSACTION_CONFLICT',
      });
    }
  }

  logger.error('Unhandled error', {
    method: req.method,
    path: req.originalUrl,
    error: err.message,
    stack: env.NODE_ENV === 'production' ? undefined : err.stack,
  });

  return res.status(500).json({
    success: false,
    message: env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    code: 'INTERNAL_ERROR',
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
