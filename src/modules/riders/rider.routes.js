const express = require('express');
const { z } = require('zod');
const { validate } = require('../../middleware/validate.middleware');
const { riderLocationRateLimiter } = require('../../middleware/rateLimit.middleware');
const { authenticate, requireRole } = require('../auth/auth.middleware');
const riderController = require('./rider.controller');

const router = express.Router();

const riderIdParamsSchema = z.object({
  id: z.string().uuid('Valid rider UUID is required'),
});

const offerParamsSchema = z.object({
  id: z.string().uuid('Valid rider UUID is required'),
  offerId: z.string().uuid('Valid offer UUID is required'),
});

const locationSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    isAvailable: z.boolean().optional(),
    available: z.boolean().optional(),
  })
  .transform((d) => ({
    lat: d.lat,
    lng: d.lng,
    isAvailable: d.isAvailable ?? d.available,
  }));

const availabilitySchema = z
  .object({
    isAvailable: z.boolean().optional(),
    is_available: z.boolean().optional(),
    available: z.boolean().optional(),
  })
  .refine(
    (d) =>
      typeof d.isAvailable === 'boolean' ||
      typeof d.is_available === 'boolean' ||
      typeof d.available === 'boolean',
    { message: 'isAvailable boolean is required' }
  )
  .transform((d) => ({
    isAvailable: d.isAvailable ?? d.is_available ?? d.available,
  }));

router.get(
  '/:id',
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(riderIdParamsSchema, 'params', 'Invalid rider ID'),
  riderController.getRider
);

router.post(
  '/:id/location',
  riderLocationRateLimiter,
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(riderIdParamsSchema, 'params', 'Invalid rider ID'),
  validate(locationSchema, 'body', 'Invalid location payload'),
  riderController.updateLocation
);

router.patch(
  '/:id/availability',
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(riderIdParamsSchema, 'params', 'Invalid rider ID'),
  validate(availabilitySchema, 'body', 'Invalid availability payload'),
  riderController.updateAvailability
);

router.get(
  '/:id/offers',
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(riderIdParamsSchema, 'params', 'Invalid rider ID'),
  riderController.getOffers
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(offerParamsSchema, 'params', 'Invalid rider or offer ID'),
  riderController.acceptOffer
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRole('RIDER', 'ADMIN'),
  validate(offerParamsSchema, 'params', 'Invalid rider or offer ID'),
  riderController.rejectOffer
);

module.exports = router;
