const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { ApiError } = require('../../utils/ApiError');
const { calculateEta } = require('../../utils/geo');
const { emitOrderUpdate, emitRiderLocation } = require('../tracking/tracking.events');
const { enqueueDispatchOrder } = require('../dispatch/dispatch.queue');

function getOnlineCutoff(now = new Date()) {
  return new Date(now.getTime() - env.RIDER_OFFLINE_AFTER_SECONDS * 1000);
}

function isRiderOnline(rider, now = new Date()) {
  if (!rider || !rider.lastLocationAt) return false;
  return new Date(rider.lastLocationAt).getTime() >= getOnlineCutoff(now).getTime();
}

function authorizeRiderAccess(user, riderId) {
  if (user.role === 'ADMIN') return;
  if (user.role === 'RIDER' && user.rider?.id === riderId) return;
  throw ApiError.forbidden('You can only access your own rider profile', 'RIDER_ACCESS_DENIED');
}

function formatOffer(offer) {
  return {
    offer_id: offer.id,
    order_id: offer.orderId,
    rider_id: offer.riderId,
    status: offer.status,
    distance_km:
      typeof offer.distanceKm === 'number' ? Number(offer.distanceKm.toFixed(3)) : null,
    attempt_number: offer.attemptNumber,
    expires_at: offer.expiresAt,
    created_at: offer.createdAt,
  };
}

/**
 * Updates rider GPS coordinates and heartbeat timestamp.
 * Pushes real-time updates to any active customer tracking streams for assigned orders.
 */
async function updateLocation(user, riderId, { lat, lng, isAvailable }) {
  authorizeRiderAccess(user, riderId);

  const now = new Date();
  const data = {
    lat,
    lng,
    lastLocationAt: now,
  };
  if (typeof isAvailable === 'boolean') {
    data.isAvailable = isAvailable;
  }

  let updatedRider;
  try {
    updatedRider = await prisma.rider.update({
      where: { id: riderId },
      data,
      select: {
        id: true,
        isAvailable: true,
        lat: true,
        lng: true,
        lastLocationAt: true,
        maxCapacity: true,
        activeDeliveries: true,
      },
    });
  } catch (err) {
    if (err.code === 'P2025') {
      throw ApiError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }
    throw err;
  }

  // Emit real-time GPS update only for active orders currently assigned to this rider
  const activeOrders = await prisma.order.findMany({
    where: {
      riderId,
      status: { in: ['READY', 'PICKED_UP'] },
    },
    select: {
      id: true,
      status: true,
      deliveryLat: true,
      deliveryLng: true,
      restaurant: { select: { lat: true, lng: true, avgPrepMinutes: true } },
    },
  });

  if (activeOrders.length > 0) {
    emitRiderLocation(
      riderId,
      activeOrders.map((o) => o.id),
      { lat, lng, updatedAt: now.toISOString() }
    );

    // Refresh ETA softly on location updates
    for (const order of activeOrders) {
      const eta = calculateEta({
        orderStatus: order.status,
        restaurantLat: order.restaurant.lat,
        restaurantLng: order.restaurant.lng,
        avgPrepMinutes: order.restaurant.avgPrepMinutes,
        riderLat: lat,
        riderLng: lng,
        deliveryLat: order.deliveryLat,
        deliveryLng: order.deliveryLng,
        now,
      });
      if (eta) {
        emitOrderUpdate(order.id, {
          event: 'order.eta',
          estimatedDeliveryAt: eta.toISOString(),
        });
      }
    }
  }

  return {
    ...updatedRider,
    online: true,
  };
}

async function getRiderProfile(user, riderId) {
  authorizeRiderAccess(user, riderId);

  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: {
      id: true,
      userId: true,
      isAvailable: true,
      lat: true,
      lng: true,
      lastLocationAt: true,
      maxCapacity: true,
      activeDeliveries: true,
      user: { select: { id: true, name: true, email: true, phone: true } },
    },
  });

  if (!rider) {
    throw ApiError.notFound('Rider not found', 'RIDER_NOT_FOUND');
  }

  return {
    ...rider,
    online: isRiderOnline(rider),
  };
}

async function updateAvailability(user, riderId, isAvailable) {
  authorizeRiderAccess(user, riderId);

  const rider = await prisma.rider.update({
    where: { id: riderId },
    data: { isAvailable },
    select: {
      id: true,
      isAvailable: true,
      lat: true,
      lng: true,
      lastLocationAt: true,
      maxCapacity: true,
      activeDeliveries: true,
    },
  });

  return {
    ...rider,
    online: isRiderOnline(rider),
  };
}

/**
 * Returns active (non-expired) PENDING offers for the rider.
 * Lazily expires overdue offers and queues redispatch so stale offers are never shown.
 */
async function getRiderOffers(user, riderId) {
  authorizeRiderAccess(user, riderId);

  const now = new Date();

  const expiredOffers = await prisma.deliveryOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { lte: now },
    },
    select: { id: true, orderId: true },
  });

  if (expiredOffers.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const exp of expiredOffers) {
        const res = await tx.deliveryOffer.updateMany({
          where: { id: exp.id, status: 'PENDING', expiresAt: { lte: now } },
          data: { status: 'EXPIRED', respondedAt: now },
        });
        if (res.count > 0) {
          await enqueueDispatchOrder(exp.orderId, { tx });
        }
      }
    });
  }

  const activeOffers = await prisma.deliveryOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'asc' },
  });

  return activeOffers.map(formatOffer);
}

/**
 * Accepts a delivery offer atomically with strict locking order to eliminate race conditions:
 *   1. Lock delivery_offers row (FOR UPDATE)
 *   2. Lock orders row (FOR UPDATE)
 *   3. Atomically increment riders.active_deliveries ONLY if online, available, and < max_capacity
 *   4. Assign order.rider_id ONLY if still NULL and status = READY
 *   5. Mark offer ACCEPTED and cancel any competing PENDING offers for the order
 */
async function acceptOffer(user, riderId, offerId) {
  authorizeRiderAccess(user, riderId);

  const now = new Date();
  const onlineCutoff = getOnlineCutoff(now);

  const txResult = await prisma.$transaction(async (tx) => {
    // Step 0: Acquire lock on the rider row FIRST.
    // Strict lock ordering (riders -> delivery_offers -> orders) eliminates 40P01 deadlocks
    // when two concurrent accepts for the same rider race and cancel sibling offers.
    const lockedRiders = await tx.$queryRaw`
      SELECT id, is_available AS "isAvailable", active_deliveries AS "activeDeliveries",
             max_capacity AS "maxCapacity", last_location_at AS "lastLocationAt"
      FROM riders
      WHERE id = ${riderId}
      FOR UPDATE
    `;

    if (lockedRiders.length === 0) {
      throw ApiError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }

    // Step 1: Lock offer row
    const offers = await tx.$queryRaw`
      SELECT id, order_id AS "orderId", rider_id AS "riderId", status, expires_at AS "expiresAt"
      FROM delivery_offers
      WHERE id = ${offerId}
      FOR UPDATE
    `;

    if (offers.length === 0) {
      throw ApiError.notFound('Delivery offer not found', 'OFFER_NOT_FOUND');
    }
    const offer = offers[0];

    if (offer.riderId !== riderId) {
      throw ApiError.forbidden('This offer belongs to another rider', 'OFFER_WRONG_RIDER');
    }

    if (offer.status !== 'PENDING') {
      throw ApiError.conflict(
        `Offer can no longer be accepted (status: ${offer.status})`,
        'OFFER_NOT_PENDING'
      );
    }

    if (new Date(offer.expiresAt).getTime() <= now.getTime()) {
      await tx.deliveryOffer.update({
        where: { id: offerId },
        data: { status: 'EXPIRED', respondedAt: now },
      });
      await enqueueDispatchOrder(offer.orderId, { tx });
      return { expired: true, orderId: offer.orderId };
    }

    // Step 2: Lock order row
    const orders = await tx.$queryRaw`
      SELECT
        o.id,
        o.status,
        o.payment_status AS "paymentStatus",
        o.rider_id AS "riderId",
        o.delivery_lat AS "deliveryLat",
        o.delivery_lng AS "deliveryLng",
        r.lat AS "restaurantLat",
        r.lng AS "restaurantLng",
        r.avg_prep_minutes AS "avgPrepMinutes"
      FROM orders o
      JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = ${offer.orderId}
      FOR UPDATE OF o
    `;

    if (orders.length === 0) {
      throw ApiError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const order = orders[0];

    if (order.riderId !== null) {
      await tx.deliveryOffer.update({
        where: { id: offerId },
        data: { status: 'CANCELLED', respondedAt: now },
      });
      throw ApiError.conflict('Order is already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
    }

    if (order.status !== 'READY' || order.paymentStatus !== 'PAID') {
      throw ApiError.conflict(
        `Order is not eligible for assignment (status: ${order.status}, payment: ${order.paymentStatus})`,
        'ORDER_NOT_DISPATCHABLE'
      );
    }

    // Step 3: Atomic conditional capacity reservation on rider
    const updatedRiders = await tx.$queryRaw`
      UPDATE riders
      SET active_deliveries = active_deliveries + 1,
          updated_at = NOW()
      WHERE id = ${riderId}
        AND is_available = true
        AND active_deliveries < max_capacity
        AND last_location_at IS NOT NULL
        AND last_location_at >= ${onlineCutoff}
      RETURNING id, lat, lng, active_deliveries AS "activeDeliveries", max_capacity AS "maxCapacity"
    `;

    if (updatedRiders.length === 0) {
      const currentRider = await tx.rider.findUnique({
        where: { id: riderId },
        select: { isAvailable: true, activeDeliveries: true, maxCapacity: true, lastLocationAt: true },
      });
      if (!currentRider) {
        throw ApiError.notFound('Rider not found', 'RIDER_NOT_FOUND');
      }
      if (!currentRider.isAvailable) {
        throw ApiError.conflict('Rider is currently marked unavailable', 'RIDER_UNAVAILABLE');
      }
      if (!isRiderOnline(currentRider, now)) {
        throw ApiError.conflict(
          `Rider is offline (last location update older than ${env.RIDER_OFFLINE_AFTER_SECONDS}s)`,
          'RIDER_OFFLINE'
        );
      }
      throw ApiError.conflict(
        `Rider is at full capacity (${currentRider.activeDeliveries}/${currentRider.maxCapacity})`,
        'RIDER_CAPACITY_EXCEEDED'
      );
    }

    const rider = updatedRiders[0];

    const eta = calculateEta({
      orderStatus: 'READY',
      restaurantLat: order.restaurantLat,
      restaurantLng: order.restaurantLng,
      avgPrepMinutes: order.avgPrepMinutes,
      riderLat: rider.lat,
      riderLng: rider.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      now,
    });

    // Step 4: Conditional order assignment
    const orderAssign = await tx.order.updateMany({
      where: {
        id: offer.orderId,
        riderId: null,
        status: 'READY',
      },
      data: {
        riderId,
        estimatedDeliveryAt: eta,
      },
    });

    if (orderAssign.count === 0) {
      throw ApiError.conflict('Order was assigned concurrently', 'ORDER_ALREADY_ASSIGNED');
    }

    // Step 5: Mark offer accepted & cancel any other pending offers
    await tx.deliveryOffer.update({
      where: { id: offerId },
      data: { status: 'ACCEPTED', respondedAt: now },
    });

    await tx.deliveryOffer.updateMany({
      where: {
        orderId: offer.orderId,
        id: { not: offerId },
        status: 'PENDING',
      },
      data: { status: 'CANCELLED', respondedAt: now },
    });

    // If this acceptance filled the rider's capacity, immediately release any other
    // PENDING offers held by this rider and redispatch those orders without waiting for TTL.
    if (rider.activeDeliveries >= rider.maxCapacity) {
      const siblingOffers = await tx.deliveryOffer.findMany({
        where: {
          riderId,
          status: 'PENDING',
          id: { not: offerId },
          orderId: { not: offer.orderId },
        },
        select: { id: true, orderId: true },
      });

      if (siblingOffers.length > 0) {
        await tx.deliveryOffer.updateMany({
          where: { id: { in: siblingOffers.map((o) => o.id) } },
          data: { status: 'CANCELLED', respondedAt: now },
        });
        for (const sib of siblingOffers) {
          await enqueueDispatchOrder(sib.orderId, { tx });
        }
      }
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId: offer.orderId,
        fromStatus: 'READY',
        toStatus: 'READY',
        actorId: user.id,
        actorRole: user.role,
        note: `Rider ${riderId} accepted delivery offer ${offerId}`,
      },
    });

    return {
      expired: false,
      offerId,
      orderId: offer.orderId,
      riderId,
      activeDeliveries: rider.activeDeliveries,
      maxCapacity: rider.maxCapacity,
      estimatedDeliveryAt: eta,
      riderLocation: { lat: rider.lat, lng: rider.lng },
    };
  });

  if (txResult.expired) {
    throw ApiError.gone(
      'Delivery offer has expired and is being redispatched to another rider',
      'OFFER_EXPIRED'
    );
  }

  emitOrderUpdate(txResult.orderId, {
    event: 'order.rider_assigned',
    riderId: txResult.riderId,
    riderLocation: txResult.riderLocation,
    estimatedDeliveryAt: txResult.estimatedDeliveryAt,
  });

  return txResult;
}

/**
 * Rejects a PENDING offer and immediately enqueues redispatch for the next nearest rider.
 */
async function rejectOffer(user, riderId, offerId) {
  authorizeRiderAccess(user, riderId);

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const offer = await tx.deliveryOffer.findUnique({
      where: { id: offerId },
    });
    if (!offer) {
      throw ApiError.notFound('Delivery offer not found', 'OFFER_NOT_FOUND');
    }
    if (offer.riderId !== riderId) {
      throw ApiError.forbidden('This offer belongs to another rider', 'OFFER_WRONG_RIDER');
    }
    if (offer.status !== 'PENDING') {
      throw ApiError.conflict(
        `Offer cannot be rejected (status: ${offer.status})`,
        'OFFER_NOT_PENDING'
      );
    }

    await tx.deliveryOffer.update({
      where: { id: offerId },
      data: { status: 'REJECTED', respondedAt: now },
    });

    const job = await enqueueDispatchOrder(offer.orderId, { tx });
    return {
      offer_id: offerId,
      order_id: offer.orderId,
      status: 'REJECTED',
      redispatchJobId: job.id,
    };
  });

  return result;
}

module.exports = {
  getOnlineCutoff,
  isRiderOnline,
  updateLocation,
  getRiderProfile,
  updateAvailability,
  getRiderOffers,
  acceptOffer,
  rejectOffer,
};
