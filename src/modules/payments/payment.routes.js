const express = require('express');
const paymentController = require('./payment.controller');

const router = express.Router();

// Note: raw body middleware is mounted specifically for /api/payments/webhook in app.js
// BEFORE express.json() so signature verification uses the exact wire bytes.
router.post('/webhook', paymentController.handleWebhook);

module.exports = router;
