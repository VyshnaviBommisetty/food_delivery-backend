const { asyncHandler } = require('../../utils/asyncHandler');
const orderService = require('./order.service');

const createOrder = asyncHandler(async (req, res) => {
  const headerKey = req.headers['idempotency-key'];
  const { order, idempotentReplay } = await orderService.createOrder(
    req.user,
    req.body,
    typeof headerKey === 'string' ? headerKey : undefined
  );

  if (idempotentReplay) {
    res.set('X-Idempotent-Replay', 'true');
  }

  res.status(idempotentReplay ? 200 : 201).json({
    success: true,
    idempotentReplay,
    message: idempotentReplay ? 'Existing order returned (idempotent replay)' : 'Order created',
    order_id: order.id,
    ...order,
    order,
  });
});

const listOrders = asyncHandler(async (req, res) => {
  const result = await orderService.listMyOrders(req.user, req.query);
  res.status(200).json({
    success: true,
    ...result,
  });
});

const getOrder = asyncHandler(async (req, res) => {
  const order = await orderService.getOrderById(req.user, req.params.id);
  res.status(200).json({
    success: true,
    ...order,
    order,
  });
});

const updateOrderStatus = asyncHandler(async (req, res) => {
  const { order, dispatchJobId } = await orderService.updateOrderStatus(
    req.user,
    req.params.id,
    req.body.status,
    req.body.reason
  );

  const response = {
    success: true,
    message: `Order status updated to ${order.status}`,
    ...order,
    order,
  };
  if (dispatchJobId) {
    response.dispatchJobId = dispatchJobId;
    response.dispatchQueued = true;
  }

  res.status(200).json(response);
});

module.exports = {
  createOrder,
  listOrders,
  getOrder,
  updateOrderStatus,
};
