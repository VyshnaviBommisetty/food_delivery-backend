const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');

const isTest = env.NODE_ENV === 'test';

const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: isTest ? 10000 : 1200,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    req.path === '/health' ||
    req.path === '/health/db' ||
    req.path === '/api/payments/webhook' ||
    req.path.startsWith('/docs'),
  message: {
    success: false,
    message: 'Too many requests, please try again shortly.',
    code: 'RATE_LIMITED',
  },
});

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isTest ? 10000 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts, please try again later.',
    code: 'AUTH_RATE_LIMITED',
  },
});

// Higher throughput for rider GPS pings (~1 ping every 5s per rider, many riders behind NAT)
const riderLocationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: isTest ? 100000 : 6000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many location updates, please slow down.',
    code: 'LOCATION_RATE_LIMITED',
  },
});

module.exports = {
  apiRateLimiter,
  authRateLimiter,
  riderLocationRateLimiter,
};
