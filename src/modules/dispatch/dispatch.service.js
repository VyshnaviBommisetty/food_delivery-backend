const { Prisma } = require('@prisma/client');
const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { haversineDistanceKm, getBoundingBox } = require('../../utils/geo');
const { logger } = require('../../utils/logger');
const { emitOrderUpdate } = require('../tracking/tracking.events');
const { enqueueDispatchOrder, enqueueOfferExpiryCheck } = require('./dispatch.queue');

/**
 * Finds nearest eligible online riders within DISPATCH_MAX_RADIUS_KM of restaurant.
 * Uses an indexed bounding-box pre-filter in PostgreSQL followed by exact Haversine sorting.
 */
async function findNearestEligibleRiders(tx, { restaurantLat, restaurantLng, excludedRiderIds, now }) {
  const onlineCutoff = new Date(now.getTime() - env.RIDER_OFFLINE_AFTER_SECONDS * 1000);
  const box = getBoundingBox(restaurantLat, restaurantLng, env.DISPATCH_MAX_RADIUS_KM);

  const where = {
    isAvailable: true,
    lastLocationAt: { gte: onlineCutoff },
    lat: { gte: box.minLat, lte: box.maxLat },
    lng: { gte: box.minLng, lte: box.maxLng },
  };

  if (excludedRiderIds.length > 0) {
    where.id = { notIn: excludedRiderIds };
  }

  const candidates = await tx.rider.findMany({
    where,
    select: {
      id: true,
      lat: true,
      lng: true,
      activeDeliveries: true,
      maxCapacity: true,
      lastLocationAt: true,
    },
  });

  return candidates
    .filter((r) => r.activeDeliveries < r.maxCapacity && r.lat !== null && r.lng !== null)
    .map((r) => ({
      ...r,
      distanceKm: haversineDistanceKm(restaurantLat, restaurantLng, r.lat, r.lng),
    }))
    .filter((r) => r.distanceKm <= env.DISPATCH_MAX_RADIUS_KM)
    .sort((a, b) => {
      if (Math.abs(a.distanceKm - b.distanceKm) > 0.001) {
        return a.distanceKm - b.distanceKm;
      }
      if (a.activeDeliveries !== b.activeDeliveries) {
        return a.activeDeliveries - b.activeDeliveries;
      }
      return new Date(b.lastLocationAt).getTime() - new Date(a.lastLocationAt).getTime();
    });
}

/**
 * Processes a DISPATCH_ORDER job safely inside a transaction:
 * - Verifies order is READY, PAID, and unassigned
 * - Expires any overdue PENDING offer
 * - Creates at most one new PENDING offer for the nearest eligible rider
 * - Schedules CHECK_OFFER_EXPIRY after DISPATCH_OFFER_TTL_SECONDS
 * - If no rider is currently available, re-queues with a short delay
 */
async function dispatchOrder(orderId) {
  const now = new Date();
  const offerExpiresAt = new Date(now.getTime() + env.DISPATCH_OFFER_TTL_SECONDS * 1000);

  let createdOffer = null;
  let noRiderRetry = false;

  try {
    await prisma.$transaction(async (tx) => {
      const orders = await tx.$queryRaw`
        SELECT
          o.id,
          o.status,
          o.payment_status AS "paymentStatus",
          o.rider_id AS "riderId",
          r.lat AS "restaurantLat",
          r.lng AS "restaurantLng"
        FROM orders o
        JOIN restaurants r ON r.id = o.restaurant_id
        WHERE o.id = ${orderId}
        FOR UPDATE OF o
      `;

      if (orders.length === 0) return;
      const order = orders[0];

      if (order.status !== 'READY' || order.paymentStatus !== 'PAID' || order.riderId !== null) {
        return;
      }

      // Check existing offers for this order
      const existingOffers = await tx.deliveryOffer.findMany({
        where: { orderId },
        select: { id: true, riderId: true, status: true, expiresAt: true },
        orderBy: { createdAt: 'asc' },
      });

      const activePending = existingOffers.find(
        (o) => o.status === 'PENDING' && new Date(o.expiresAt).getTime() > now.getTime()
      );
      if (activePending) {
        return; // Already waiting for a rider to respond
      }

      // Expire any stale pending offers first
      for (const o of existingOffers) {
        if (o.status === 'PENDING' && new Date(o.expiresAt).getTime() <= now.getTime()) {
          await tx.deliveryOffer.update({
            where: { id: o.id },
            data: { status: 'EXPIRED', respondedAt: now },
          });
        }
      }

      // Exclude riders who already rejected or let an offer expire for this order
      const excludedRiderIds = [...new Set(existingOffers.map((o) => o.riderId))];

      const eligible = await findNearestEligibleRiders(tx, {
        restaurantLat: order.restaurantLat,
        restaurantLng: order.restaurantLng,
        excludedRiderIds,
        now,
      });

      if (eligible.length === 0) {
        noRiderRetry = true;
        // Schedule a retry after 5 seconds in case riders come online or free up capacity
        await tx.dispatchJob.create({
          data: {
            orderId,
            type: 'DISPATCH_ORDER',
            status: 'PENDING',
            runAt: new Date(now.getTime() + 5000),
            payload: { reason: 'NO_ELIGIBLE_RIDER' },
          },
        });
        return;
      }

      const selected = eligible[0];
      const attemptNumber = existingOffers.length + 1;

      createdOffer = await tx.deliveryOffer.create({
        data: {
          orderId,
          riderId: selected.id,
          status: 'PENDING',
          distanceKm: selected.distanceKm,
          attemptNumber,
          expiresAt: offerExpiresAt,
        },
      });

      await enqueueOfferExpiryCheck(orderId, createdOffer.id, offerExpiresAt, { tx });
    });
  } catch (err) {
    // Partial unique index caught a concurrent offer creation — safe no-op
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { action: 'ALREADY_HAS_PENDING_OFFER', orderId };
    }
    throw err;
  }

  if (createdOffer) {
    logger.info('Dispatch offer created', {
      orderId,
      offerId: createdOffer.id,
      riderId: createdOffer.riderId,
      distanceKm: Number(createdOffer.distanceKm.toFixed(3)),
      attempt: createdOffer.attemptNumber,
    });
    emitOrderUpdate(orderId, {
      event: 'dispatch.offer_created',
      offerId: createdOffer.id,
      attemptNumber: createdOffer.attemptNumber,
      expiresAt: createdOffer.expiresAt,
    });
    return { action: 'OFFER_CREATED', offer: createdOffer };
  }

  if (noRiderRetry) {
    logger.warn('No eligible riders found; scheduled retry', { orderId });
    emitOrderUpdate(orderId, {
      event: 'dispatch.no_riders_available',
      message: 'Waiting for an available rider nearby',
    });
    return { action: 'RETRY_SCHEDULED', orderId };
  }

  return { action: 'NOOP', orderId };
}

/**
 * Handles CHECK_OFFER_EXPIRY job: if an offer is still PENDING past expiresAt,
 * mark it EXPIRED and immediately queue redispatch for the next nearest rider.
 */
async function expireOfferIfNeeded(orderId, offerId) {
  const now = new Date();
  let expired = false;

  await prisma.$transaction(async (tx) => {
    const res = await tx.deliveryOffer.updateMany({
      where: {
        id: offerId,
        status: 'PENDING',
        expiresAt: { lte: now },
      },
      data: {
        status: 'EXPIRED',
        respondedAt: now,
      },
    });

    if (res.count > 0) {
      expired = true;
      await enqueueDispatchOrder(orderId, { tx });
    }
  });

  if (expired) {
    logger.info('Expired offer and queued redispatch', { orderId, offerId });
  }

  return { expired };
}

module.exports = {
  findNearestEligibleRiders,
  dispatchOrder,
  expireOfferIfNeeded,
};
