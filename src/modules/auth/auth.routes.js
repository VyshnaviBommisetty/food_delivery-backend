const express = require('express');
const { z } = require('zod');
const { validate } = require('../../middleware/validate.middleware');
const { authRateLimiter } = require('../../middleware/rateLimit.middleware');
const { authenticate, requireAdminOrProvisionKey } = require('./auth.middleware');
const authController = require('./auth.controller');

const router = express.Router();

const registerSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().min(1, 'Name is required').max(120),
  phone: z.string().min(6).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

const provisionSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().min(1).max(120),
  phone: z.string().min(6).max(20).optional(),
  role: z.enum(['RESTAURANT', 'RIDER', 'ADMIN']),
  restaurant: z
    .object({
      name: z.string().min(1).max(120).optional(),
      address: z.string().max(255).optional(),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      avgPrepMinutes: z.number().int().min(1).max(120).optional(),
    })
    .optional(),
  rider: z
    .object({
      isAvailable: z.boolean().optional(),
      maxCapacity: z.number().int().min(1).max(10).optional(),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    })
    .optional(),
});

router.post(
  '/register',
  authRateLimiter,
  validate(registerSchema, 'body', 'Invalid registration data'),
  authController.register
);

router.post(
  '/login',
  authRateLimiter,
  validate(loginSchema, 'body', 'Invalid login data'),
  authController.login
);

router.get('/me', authenticate, authController.me);

router.post(
  '/provision',
  requireAdminOrProvisionKey,
  validate(provisionSchema, 'body', 'Invalid provisioning data'),
  authController.provision
);

module.exports = router;
