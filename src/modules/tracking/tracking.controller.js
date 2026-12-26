const { asyncHandler } = require('../../utils/asyncHandler');
const trackingService = require('./tracking.service');
const { trackingEvents } = require('./tracking.events');

/**
 * GET /api/orders/:id/track
 * - If Accept includes "text/event-stream" or ?stream=true: opens a live SSE stream
 *   emitting the initial snapshot and every subsequent status/location update.
 * - Otherwise: returns a single JSON tracking snapshot.
 */
const trackOrder = asyncHandler(async (req, res) => {
  const orderId = req.params.id;
  const snapshot = await trackingService.getTrackingSnapshot(req.user, orderId);

  const wantsStream =
    req.query.stream === 'true' ||
    (typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('text/event-stream'));

  if (!wantsStream) {
    return res.status(200).json({
      success: true,
      tracking: snapshot,
    });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const sendEvent = (eventName, payload) => {
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  sendEvent('snapshot', snapshot);

  const channel = `order:${orderId}`;
  const onUpdate = (payload) => {
    sendEvent(payload.event || 'update', payload);
  };

  trackingEvents.on(channel, onUpdate);

  // Keep proxies and load balancers from closing idle SSE streams
  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15000);
  heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    trackingEvents.off(channel, onUpdate);
  });
});

module.exports = {
  trackOrder,
};
