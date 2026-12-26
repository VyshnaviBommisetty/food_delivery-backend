const EventEmitter = require('events');

/**
 * In-process pub/sub bridge decoupling domain services (orders, riders,
 * dispatch, payments) from transport layers (SSE and Socket.IO).
 */
const trackingEvents = new EventEmitter();
trackingEvents.setMaxListeners(500);

function emitOrderUpdate(orderId, payload) {
  trackingEvents.emit(`order:${orderId}`, {
    orderId,
    timestamp: new Date().toISOString(),
    ...payload,
  });
}

function emitRiderLocation(riderId, orderIds, location) {
  for (const orderId of orderIds) {
    trackingEvents.emit(`order:${orderId}`, {
      orderId,
      event: 'rider.location',
      riderId,
      location,
      timestamp: new Date().toISOString(),
    });
  }
}

module.exports = {
  trackingEvents,
  emitOrderUpdate,
  emitRiderLocation,
};
