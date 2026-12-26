const { prisma } = require('../../db/prisma');
const { ApiError } = require('../../utils/ApiError');
const { calculateEta } = require('../../utils/geo');
const { isRiderOnline } = require('../riders/rider.service');

/**
 * Loads an authorized real-time tracking snapshot for a single order.
 * Only the owning customer, owning restaurant, assigned rider, or admin can track.
 */
async function getTrackingSnapshot(user, orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      riderId: true,
      status: true,
      paymentStatus: true,
      deliveryLat: true,
      deliveryLng: true,
      estimatedDeliveryAt: true,
      placedAt: true,
      acceptedAt: true,
      readyAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      cancelledAt: true,
      updatedAt: true,
      restaurant: {
        select: {
          id: true,
          name: true,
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
          user: { select: { name: true, phone: true } },
        },
      },
    },
  });

  if (!order) {
    throw ApiError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  const isCustomer = order.customerId === user.id;
  const isRestaurant = user.restaurant && order.restaurantId === user.restaurant.id;
  const isRider = user.rider && order.riderId === user.rider.id;
  const isAdmin = user.role === 'ADMIN';

  if (!isCustomer && !isRestaurant && !isRider && !isAdmin) {
    throw ApiError.forbidden('You are not authorized to track this order', 'TRACKING_FORBIDDEN');
  }

  const eta =
    calculateEta({
      orderStatus: order.status,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      avgPrepMinutes: order.restaurant.avgPrepMinutes,
      riderLat: order.rider?.lat,
      riderLng: order.rider?.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
    }) || order.estimatedDeliveryAt;

  const etaMinutes = eta ? Math.max(0, Math.ceil((new Date(eta).getTime() - Date.now()) / 60000)) : null;

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    estimated_delivery_at: eta,
    eta_minutes: etaMinutes,
    restaurant: {
      id: order.restaurant.id,
      name: order.restaurant.name,
      lat: order.restaurant.lat,
      lng: order.restaurant.lng,
    },
    rider: order.rider
      ? {
          id: order.rider.id,
          name: order.rider.user.name,
          phone: order.rider.user.phone,
          online: isRiderOnline(order.rider),
          location:
            order.rider.lat !== null && order.rider.lng !== null
              ? {
                  lat: order.rider.lat,
                  lng: order.rider.lng,
                  updatedAt: order.rider.lastLocationAt,
                }
              : null,
        }
      : null,
    rider_location:
      order.rider && order.rider.lat !== null && order.rider.lng !== null
        ? {
            lat: order.rider.lat,
            lng: order.rider.lng,
            updatedAt: order.rider.lastLocationAt,
          }
        : null,
    updated_at: order.updatedAt,
  };
}

module.exports = {
  getTrackingSnapshot,
};
