const { Prisma } = require('@prisma/client');
const { prisma } = require('../../db/prisma');
const { ApiError } = require('../../utils/ApiError');
const { calculateEta } = require('../../utils/geo');
const { enqueueDispatchOrder } = require('../dispatch/dispatch.queue');
const { emitOrderUpdate } = require('../tracking/tracking.events');

/**
 * Explicit Order State Machine.
 * Any transition not listed here is rejected with 409 Conflict.
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
});

function isValidTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

const ORDER_PUBLIC_INCLUDE = {
  restaurant: {
    select: {
      id: true,
      name: true,
      address: true,
      lat: true,
      lng: true,
      avgPrepMinutes: true,
    },
  },
  rider: {
    select: {
      id: true,
      lat: true,
      lng: true,
      lastLocationAt: true,
      isAvailable: true,
      user: { select: { id: true, name: true, phone: true } },
    },
  },
};

function formatOrder(order) {
  return {
    id: order.id,
    order_id: order.id,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    riderId: order.riderId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    amountPaise: order.amountPaise,
    amount_paise: order.amountPaise,
    total: order.amountPaise,
    items: order.items,
    deliveryAddress: order.deliveryAddress,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    estimatedDeliveryAt: order.estimatedDeliveryAt,
    placedAt: order.placedAt,
    acceptedAt: order.acceptedAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancelReason: order.cancelReason,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    restaurant: order.restaurant || undefined,
    rider: order.rider || undefined,
    statusHistory: order.statusHistory || undefined,
  };
}

function resolveAmountPaise(body) {
  const explicit = body.amount_paise ?? body.amountPaise ?? body.amount;
  if (explicit !== undefined) {
    return explicit;
  }

  if (Array.isArray(body.items) && body.items.length > 0) {
    let total = 0;
    for (const item of body.items) {
      const price = item.unit_price_paise ?? item.unitPricePaise;
      if (typeof price !== 'number' || !Number.isInteger(price) || price <= 0) {
        throw ApiError.badRequest(
          'Each item must include positive integer unit_price_paise when amount is omitted'
        );
      }
      total += price * item.quantity;
    }
    return total;
  }

  throw ApiError.badRequest(
    'Order amount is required (provide positive integer amount_paise, amount, or priced items)'
  );
}

/**
 * Creates a new order with strict Idempotency-Key deduplication.
 * Safe under concurrent retries with the same key thanks to DB unique constraint
 * on (customer_id, idempotency_key).
 */
async function createOrder(user, body, headerIdempotencyKey) {
  if (user.role !== 'CUSTOMER' && user.role !== 'ADMIN') {
    throw ApiError.forbidden('Only customers can place orders', 'CUSTOMER_ONLY');
  }

  const restaurantId = body.restaurant_id || body.restaurantId;
  const amountPaise = resolveAmountPaise(body);
  const idempotencyKey = (
    headerIdempotencyKey ||
    body.idempotency_key ||
    body.idempotencyKey ||
    ''
  ).trim() || null;

  if (idempotencyKey) {
    const existing = await prisma.order.findUnique({
      where: {
        customerId_idempotencyKey: {
          customerId: user.id,
          idempotencyKey,
        },
      },
      include: ORDER_PUBLIC_INCLUDE,
    });
    if (existing) {
      return { order: formatOrder(existing), idempotentReplay: true };
    }
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    select: { id: true, lat: true, lng: true, isOpen: true, avgPrepMinutes: true },
  });

  if (!restaurant) {
    throw ApiError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }
  if (!restaurant.isOpen) {
    throw ApiError.conflict('Restaurant is currently closed', 'RESTAURANT_CLOSED');
  }

  const deliveryLat = body.delivery_lat ?? body.deliveryLat ?? null;
  const deliveryLng = body.delivery_lng ?? body.deliveryLng ?? null;
  const deliveryAddress = body.delivery_address ?? body.deliveryAddress ?? null;

  const estimatedDeliveryAt = calculateEta({
    orderStatus: 'PLACED',
    restaurantLat: restaurant.lat,
    restaurantLng: restaurant.lng,
    avgPrepMinutes: restaurant.avgPrepMinutes,
    deliveryLat,
    deliveryLng,
  });

  try {
    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          customerId: user.id,
          restaurantId: restaurant.id,
          idempotencyKey,
          status: 'PLACED',
          paymentStatus: 'PENDING',
          amountPaise,
          items: body.items || null,
          deliveryAddress,
          deliveryLat,
          deliveryLng,
          estimatedDeliveryAt,
          placedAt: new Date(),
        },
        include: ORDER_PUBLIC_INCLUDE,
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: created.id,
          fromStatus: null,
          toStatus: 'PLACED',
          actorId: user.id,
          actorRole: user.role,
          note: 'Order placed by customer',
        },
      });

      return created;
    });

    return { order: formatOrder(order), idempotentReplay: false };
  } catch (err) {
    // Handle concurrent duplicate request racing past the initial findUnique check
    if (
      idempotencyKey &&
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const existing = await prisma.order.findUnique({
        where: {
          customerId_idempotencyKey: {
            customerId: user.id,
            idempotencyKey,
          },
        },
        include: ORDER_PUBLIC_INCLUDE,
      });
      if (existing) {
        return { order: formatOrder(existing), idempotentReplay: true };
      }
    }
    throw err;
  }
}

async function getOrderById(user, orderId, { includeHistory = true } = {}) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      ...ORDER_PUBLIC_INCLUDE,
      statusHistory: includeHistory ? { orderBy: { createdAt: 'asc' } } : false,
    },
  });

  if (!order) {
    throw ApiError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  const isCustomerOwner = order.customerId === user.id;
  const isRestaurantOwner = user.restaurant && order.restaurantId === user.restaurant.id;
  const isAssignedRider = user.rider && order.riderId === user.rider.id;
  const isAdmin = user.role === 'ADMIN';

  if (!isCustomerOwner && !isRestaurantOwner && !isAssignedRider && !isAdmin) {
    throw ApiError.forbidden('You do not have access to this order', 'ORDER_ACCESS_DENIED');
  }

  return formatOrder(order);
}

async function listMyOrders(user, { page = 1, limit = 20, status } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const skip = (safePage - 1) * safeLimit;

  const where = {};
  if (status) where.status = status;

  if (user.role === 'CUSTOMER') {
    where.customerId = user.id;
  } else if (user.role === 'RESTAURANT') {
    if (!user.restaurant) throw ApiError.forbidden('No restaurant linked to this account');
    where.restaurantId = user.restaurant.id;
  } else if (user.role === 'RIDER') {
    if (!user.rider) throw ApiError.forbidden('No rider profile linked to this account');
    where.riderId = user.rider.id;
  }

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: ORDER_PUBLIC_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
    }),
    prisma.order.count({ where }),
  ]);

  return {
    orders: orders.map(formatOrder),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

/**
 * Transitions an order through the validated state machine inside a DB transaction.
 * When transitioning to READY, atomically enqueues a durable async DISPATCH_ORDER job.
 */
async function updateOrderStatus(user, orderId, nextStatus, reason = null) {
  const updatedOrder = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { id: true, ownerId: true, lat: true, lng: true, avgPrepMinutes: true },
        },
        rider: {
          select: { id: true, userId: true, lat: true, lng: true },
        },
      },
    });

    if (!order) {
      throw ApiError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    // General access check so unrelated users always get 403 and cannot probe order state
    const isAdmin = user.role === 'ADMIN';
    const isRestaurantOwner = user.role === 'RESTAURANT' && user.restaurant?.id === order.restaurantId;
    const isCustomerOwner = user.role === 'CUSTOMER' && order.customerId === user.id;
    const isAssignedRider = user.role === 'RIDER' && user.rider?.id === order.riderId;

    if (!isAdmin && !isRestaurantOwner && !isCustomerOwner && !isAssignedRider) {
      throw ApiError.forbidden('You do not have access to this order', 'ORDER_ACCESS_DENIED');
    }

    // Validate state machine transition first for authorized participants
    if (!isValidTransition(order.status, nextStatus)) {
      throw ApiError.conflict(
        `Invalid order status transition: ${order.status} -> ${nextStatus}`,
        'INVALID_STATE_TRANSITION'
      );
    }

    // Authorization per target transition
    if (nextStatus === 'ACCEPTED' || nextStatus === 'READY') {
      if (!isRestaurantOwner && !isAdmin) {
        throw ApiError.forbidden(
          `Only the owning restaurant or admin can mark an order ${nextStatus}`,
          'ORDER_UPDATE_FORBIDDEN'
        );
      }
    } else if (nextStatus === 'PICKED_UP') {
      if (!isAssignedRider && !isRestaurantOwner && !isAdmin) {
        throw ApiError.forbidden(
          'Only the assigned rider, restaurant, or admin can mark an order PICKED_UP',
          'ORDER_UPDATE_FORBIDDEN'
        );
      }
    } else if (nextStatus === 'DELIVERED') {
      if (!isAssignedRider && !isAdmin) {
        throw ApiError.forbidden(
          'Only the assigned rider or admin can mark an order DELIVERED',
          'ORDER_UPDATE_FORBIDDEN'
        );
      }
    } else if (nextStatus === 'CANCELLED') {
      const canCustomerCancel = isCustomerOwner && order.status === 'PLACED';
      if (!canCustomerCancel && !isRestaurantOwner && !isAdmin) {
        throw ApiError.forbidden(
          isCustomerOwner
            ? 'Customers can only cancel orders while status is PLACED'
            : 'You are not authorized to cancel this order',
          'ORDER_CANCEL_FORBIDDEN'
        );
      }
    }

    // Business rule: order cannot be accepted/dispatched before payment succeeds
    if ((nextStatus === 'ACCEPTED' || nextStatus === 'READY') && order.paymentStatus !== 'PAID') {
      throw ApiError.conflict(
        `Order payment must be PAID before transitioning to ${nextStatus} (current: ${order.paymentStatus})`,
        'PAYMENT_REQUIRED'
      );
    }

    if (nextStatus === 'PICKED_UP' && !order.riderId) {
      throw ApiError.conflict(
        'Cannot mark order PICKED_UP before a rider is assigned',
        'RIDER_NOT_ASSIGNED'
      );
    }

    const now = new Date();
    const updateData = { status: nextStatus };

    if (nextStatus === 'ACCEPTED') updateData.acceptedAt = now;
    if (nextStatus === 'READY') updateData.readyAt = now;
    if (nextStatus === 'PICKED_UP') updateData.pickedUpAt = now;
    if (nextStatus === 'DELIVERED') updateData.deliveredAt = now;
    if (nextStatus === 'CANCELLED') {
      updateData.cancelledAt = now;
      updateData.cancelReason = reason || `Cancelled by ${user.role}`;
    }

    updateData.estimatedDeliveryAt = calculateEta({
      orderStatus: nextStatus,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      avgPrepMinutes: order.restaurant.avgPrepMinutes,
      riderLat: order.rider?.lat,
      riderLng: order.rider?.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      now,
    });

    // Conditional update prevents two concurrent transitions from both succeeding
    const conditionalResult = await tx.order.updateMany({
      where: {
        id: orderId,
        status: order.status,
      },
      data: updateData,
    });

    if (conditionalResult.count === 0) {
      throw ApiError.conflict(
        'Order status changed concurrently; please refresh and retry',
        'CONCURRENT_STATUS_CHANGE'
      );
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: order.status,
        toStatus: nextStatus,
        actorId: user.id,
        actorRole: user.role,
        note: reason || `Status transitioned from ${order.status} to ${nextStatus}`,
      },
    });

    // Release rider capacity atomically when delivered or cancelled after assignment
    if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && order.riderId) {
      await tx.$executeRaw`
        UPDATE riders
        SET active_deliveries = GREATEST(active_deliveries - 1, 0),
            updated_at = NOW()
        WHERE id = ${order.riderId}
      `;
    }

    // Cancel any open delivery offers if order is cancelled
    if (nextStatus === 'CANCELLED') {
      await tx.deliveryOffer.updateMany({
        where: { orderId, status: 'PENDING' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
    }

    // Transactional outbox: enqueue async dispatch job when order becomes READY
    let dispatchJob = null;
    if (nextStatus === 'READY' && !order.riderId) {
      dispatchJob = await enqueueDispatchOrder(orderId, { tx });
    }

    const fresh = await tx.order.findUnique({
      where: { id: orderId },
      include: ORDER_PUBLIC_INCLUDE,
    });

    return { order: fresh, dispatchJobId: dispatchJob?.id || null };
  });

  emitOrderUpdate(orderId, {
    event: 'order.status',
    status: updatedOrder.order.status,
    paymentStatus: updatedOrder.order.paymentStatus,
    riderId: updatedOrder.order.riderId,
    estimatedDeliveryAt: updatedOrder.order.estimatedDeliveryAt,
  });

  return {
    order: formatOrder(updatedOrder.order),
    dispatchJobId: updatedOrder.dispatchJobId,
  };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  isValidTransition,
  ORDER_PUBLIC_INCLUDE,
  formatOrder,
  createOrder,
  getOrderById,
  listMyOrders,
  updateOrderStatus,
};
