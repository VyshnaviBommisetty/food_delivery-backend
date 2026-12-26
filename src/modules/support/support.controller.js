const { asyncHandler } = require('../../utils/asyncHandler');
const supportService = require('./support.service');

const ask = asyncHandler(async (req, res) => {
  const question = req.body.question || req.body.message;
  const orderId = req.body.order_id || req.body.orderId || null;

  const result = await supportService.askSupport(req.user, { question, orderId });

  res.status(200).json({
    success: true,
    ...result,
  });
});

module.exports = { ask };
