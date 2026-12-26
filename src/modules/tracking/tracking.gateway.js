const { Server } = require('socket.io');
const { env } = require('../../config/env');
const { prisma } = require('../../db/prisma');
const { logger } = require('../../utils/logger');
const { verifyToken } = require('../auth/auth.service');
const { getTrackingSnapshot } = require('./tracking.service');
const { trackingEvents } = require('./tracking.events');

/**
 * Attaches Socket.IO real-time order tracking gateway to the HTTP server.
 * Clients authenticate with JWT in handshake.auth.token or Authorization header,
 * then emit "order:subscribe" with { orderId }.
 */
function attachTrackingGateway(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(','),
      methods: ['GET', 'POST'],
    },
    path: '/socket.io',
  });

  io.use(async (socket, next) => {
    try {
      const authToken =
        socket.handshake.auth?.token ||
        (socket.handshake.headers.authorization?.startsWith('Bearer ')
          ? socket.handshake.headers.authorization.slice(7).trim()
          : null);

      if (!authToken) {
        return next(new Error('Authentication token required'));
      }

      const payload = verifyToken(authToken);
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          role: true,
          restaurant: { select: { id: true } },
          rider: { select: { id: true } },
        },
      });

      if (!user) {
        return next(new Error('User not found'));
      }

      socket.user = user;
      return next();
    } catch (_err) {
      return next(new Error('Invalid authentication token'));
    }
  });

  io.on('connection', (socket) => {
    const subscriptions = new Map();

    socket.on('order:subscribe', async (payload = {}, ack) => {
      const orderId = payload.orderId || payload.order_id;
      if (!orderId || typeof orderId !== 'string') {
        if (typeof ack === 'function') ack({ ok: false, error: 'orderId is required' });
        return;
      }

      try {
        const snapshot = await getTrackingSnapshot(socket.user, orderId);

        if (!subscriptions.has(orderId)) {
          const channel = `order:${orderId}`;
          const listener = (eventPayload) => {
            socket.emit('order:update', eventPayload);
          };
          trackingEvents.on(channel, listener);
          subscriptions.set(orderId, { channel, listener });
        }

        socket.emit('order:snapshot', snapshot);
        if (typeof ack === 'function') ack({ ok: true, snapshot });
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: err.message });
        } else {
          socket.emit('order:error', { orderId, error: err.message });
        }
      }
    });

    socket.on('order:unsubscribe', (payload = {}) => {
      const orderId = payload.orderId || payload.order_id;
      const sub = subscriptions.get(orderId);
      if (sub) {
        trackingEvents.off(sub.channel, sub.listener);
        subscriptions.delete(orderId);
      }
    });

    socket.on('disconnect', () => {
      for (const sub of subscriptions.values()) {
        trackingEvents.off(sub.channel, sub.listener);
      }
      subscriptions.clear();
    });
  });

  logger.info('Socket.IO tracking gateway attached at /socket.io');
  return io;
}

module.exports = { attachTrackingGateway };
