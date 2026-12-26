const { asyncHandler } = require('../../utils/asyncHandler');
const paymentService = require('./payment.service');

const handleWebhook = asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-signature'];
  const result = await paymentService.processPaymentWebhook(req.body, signatureHeader);

  res.status(200).json({
    success: true,
    duplicate: result.duplicate,
    event_id: result.eventId,
    order_id: result.orderId,
    status: result.status,
    paymentStatus: result.paymentStatus,
  });
});

module.exports = {
  handleWebhook,
};
