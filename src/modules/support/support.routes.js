const express = require('express');
const { z } = require('zod');
const { validate } = require('../../middleware/validate.middleware');
const { authenticate } = require('../auth/auth.middleware');
const supportController = require('./support.controller');

const router = express.Router();

const askSchema = z
  .object({
    question: z.string().min(2).max(1000).optional(),
    message: z.string().min(2).max(1000).optional(),
    order_id: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
  })
  .refine((d) => Boolean(d.question || d.message), {
    message: 'question is required',
    path: ['question'],
  });

router.post(
  '/ask',
  authenticate,
  validate(askSchema, 'body', 'Invalid support question'),
  supportController.ask
);

module.exports = router;
