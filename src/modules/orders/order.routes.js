const express = require('express');
const { validate } = require('../../middleware/validate.middleware');
const { authenticate, authenticateTracking } = require('../auth/auth.middleware');
const orderController = require('./order.controller');
const trackingController = require('../tracking/tracking.controller');
const {
  createOrderSchema,
  updateOrderStatusSchema,
  orderIdParamsSchema,
} = require('./order.validation');

const router = express.Router();

router.post(
  '/',
  authenticate,
  validate(createOrderSchema, 'body', 'Invalid order data'),
  orderController.createOrder
);

router.get('/', authenticate, orderController.listOrders);

router.get(
  '/:id',
  authenticate,
  validate(orderIdParamsSchema, 'params', 'Invalid order ID'),
  orderController.getOrder
);

router.post(
  '/:id/status',
  authenticate,
  validate(orderIdParamsSchema, 'params', 'Invalid order ID'),
  validate(updateOrderStatusSchema, 'body', 'Invalid order status update'),
  orderController.updateOrderStatus
);

// Real-time tracking (supports Server-Sent Events with Accept: text/event-stream or JSON snapshot)
router.get(
  '/:id/track',
  authenticateTracking,
  validate(orderIdParamsSchema, 'params', 'Invalid order ID'),
  trackingController.trackOrder
);

module.exports = router;
