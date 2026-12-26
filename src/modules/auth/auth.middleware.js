const crypto = require('crypto');
const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { ApiError } = require('../../utils/ApiError');
const { verifyToken } = require('./auth.service');

/**
 * Extracts Bearer token from Authorization header (or query token for SSE clients).
 */
function extractToken(req, allowQueryToken = false) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

function createAuthMiddleware({ allowQueryToken = false } = {}) {
  return async function authenticate(req, _res, next) {
    try {
      const token = extractToken(req, allowQueryToken);
      if (!token) {
        return next(ApiError.unauthorized('Missing authentication token', 'TOKEN_MISSING'));
      }

      let payload;
      try {
        payload = verifyToken(token);
      } catch (_err) {
        return next(
          ApiError.unauthorized('Invalid or expired authentication token', 'TOKEN_INVALID')
        );
      }

      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          restaurant: { select: { id: true, name: true, lat: true, lng: true } },
          rider: { select: { id: true, maxCapacity: true, activeDeliveries: true, isAvailable: true } },
        },
      });

      if (!user) {
        return next(ApiError.unauthorized('Authenticated user no longer exists', 'USER_NOT_FOUND'));
      }

      req.user = user;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

const authenticate = createAuthMiddleware({ allowQueryToken: false });
const authenticateTracking = createAuthMiddleware({ allowQueryToken: true });

function requireRole(...allowedRoles) {
  return function roleGuard(req, _res, next) {
    if (!req.user) {
      return next(ApiError.unauthorized('Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        ApiError.forbidden(
          `Role ${req.user.role} is not authorized for this resource`,
          'INSUFFICIENT_ROLE'
        )
      );
    }
    return next();
  };
}

/**
 * Allows either an authenticated ADMIN user OR a valid X-Admin-Provision-Key header
 * using timing-safe comparison.
 */
async function requireAdminOrProvisionKey(req, res, next) {
  const providedKey = req.headers['x-admin-provision-key'];
  if (typeof providedKey === 'string' && env.ADMIN_PROVISION_KEY) {
    const a = Buffer.from(providedKey);
    const b = Buffer.from(env.ADMIN_PROVISION_KEY);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return next();
    }
    return next(ApiError.forbidden('Invalid provision key', 'INVALID_PROVISION_KEY'));
  }

  return authenticate(req, res, (err) => {
    if (err) return next(err);
    if (req.user.role !== 'ADMIN') {
      return next(ApiError.forbidden('Admin access required', 'ADMIN_REQUIRED'));
    }
    return next();
  });
}

module.exports = {
  authenticate,
  authenticateTracking,
  requireRole,
  requireAdminOrProvisionKey,
};
