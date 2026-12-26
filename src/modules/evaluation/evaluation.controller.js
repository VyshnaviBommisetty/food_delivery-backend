const crypto = require('crypto');
const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { ApiError } = require('../../utils/ApiError');
const { asyncHandler } = require('../../utils/asyncHandler');
const { hashPassword, signToken } = require('../auth/auth.service');

/**
 * Generates isolated evaluation actors (riders, restaurants, customers) with valid JWTs.
 * STRICTLY guarded by EVAL_MODE=true environment flag.
 */
const createEvalActors = asyncHandler(async (req, res) => {
  if (!env.EVAL_MODE) {
    throw ApiError.forbidden(
      'Evaluation actor endpoint is disabled (set EVAL_MODE=true only in evaluation environments)',
      'EVAL_MODE_DISABLED'
    );
  }

  const {
    riders: riderCount = 0,
    restaurants: restaurantCount = 0,
    customers: customerCount = 0,
    near = { lat: 16.5, lng: 80.6 },
    rider_capacity: riderCapacity = 1,
  } = req.body;

  const batchId = crypto.randomBytes(4).toString('hex');
  // Hash one random ephemeral password per batch for fast bulk actor creation
  const sharedPasswordHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
  const now = new Date();

  const created = await prisma.$transaction(async (tx) => {
    const customers = [];
    const restaurants = [];
    const riders = [];

    for (let i = 0; i < customerCount; i += 1) {
      const user = await tx.user.create({
        data: {
          email: `eval-customer-${batchId}-${i}@tomato.local`,
          passwordHash: sharedPasswordHash,
          name: `Eval Customer ${i + 1}`,
          role: 'CUSTOMER',
        },
        select: { id: true, email: true, name: true, role: true },
      });
      customers.push({
        id: user.id,
        user_id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        token: signToken(user),
      });
    }

    for (let i = 0; i < restaurantCount; i += 1) {
      const jitterLat = (i % 5) * 0.002;
      const jitterLng = Math.floor(i / 5) * 0.002;
      const user = await tx.user.create({
        data: {
          email: `eval-restaurant-${batchId}-${i}@tomato.local`,
          passwordHash: sharedPasswordHash,
          name: `Eval Restaurant ${i + 1}`,
          role: 'RESTAURANT',
        },
        select: { id: true, email: true, name: true, role: true },
      });
      const restaurant = await tx.restaurant.create({
        data: {
          ownerId: user.id,
          name: `Eval Kitchen ${batchId}-${i + 1}`,
          lat: near.lat + jitterLat,
          lng: near.lng + jitterLng,
          avgPrepMinutes: 15,
          isOpen: true,
        },
      });
      restaurants.push({
        id: restaurant.id,
        restaurant_id: restaurant.id,
        user_id: user.id,
        email: user.email,
        name: restaurant.name,
        lat: restaurant.lat,
        lng: restaurant.lng,
        role: user.role,
        token: signToken(user),
      });
    }

    for (let i = 0; i < riderCount; i += 1) {
      // Spread riders outward slightly near the anchor coordinate
      const angle = (i / Math.max(riderCount, 1)) * 2 * Math.PI;
      const radiusDeg = 0.001 + (i % 10) * 0.0012;
      const lat = near.lat + Math.sin(angle) * radiusDeg;
      const lng = near.lng + Math.cos(angle) * radiusDeg;

      const user = await tx.user.create({
        data: {
          email: `eval-rider-${batchId}-${i}@tomato.local`,
          passwordHash: sharedPasswordHash,
          name: `Eval Rider ${i + 1}`,
          role: 'RIDER',
        },
        select: { id: true, email: true, name: true, role: true },
      });
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          isAvailable: true,
          lat,
          lng,
          lastLocationAt: now,
          maxCapacity: riderCapacity,
          activeDeliveries: 0,
        },
      });
      riders.push({
        id: rider.id,
        rider_id: rider.id,
        user_id: user.id,
        email: user.email,
        name: user.name,
        lat: rider.lat,
        lng: rider.lng,
        capacity: rider.maxCapacity,
        max_capacity: rider.maxCapacity,
        role: user.role,
        token: signToken(user),
      });
    }

    return { customers, restaurants, riders };
  });

  res.status(201).json({
    success: true,
    batch_id: batchId,
    ...created,
  });
});

module.exports = { createEvalActors };
