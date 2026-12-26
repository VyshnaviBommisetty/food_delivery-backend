const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';

const { haversineDistanceKm, getBoundingBox, calculateEta } = require('../../src/utils/geo');
const { sanitize } = require('../../src/utils/logger');
const { isValidTransition } = require('../../src/modules/orders/order.service');
const {
  computeWebhookSignature,
  verifyWebhookSignature,
  parseSignatureHeader,
} = require('../../src/modules/payments/payment.service');
const { toolClassifyDelay } = require('../../src/modules/support/support.service');
const { env } = require('../../src/config/env');

describe('Geo & ETA Utilities', () => {
  it('computes accurate Haversine distance', () => {
    const zero = haversineDistanceKm(16.5, 80.6, 16.5, 80.6);
    assert.equal(zero, 0);

    // ~1 degree latitude ≈ 111.19 km
    const oneDeg = haversineDistanceKm(16.0, 80.6, 17.0, 80.6);
    assert.ok(oneDeg > 110 && oneDeg < 112.5, `Expected ~111.2km, got ${oneDeg}`);
  });

  it('builds a symmetric bounding box containing the center point', () => {
    const box = getBoundingBox(16.5, 80.6, 10);
    assert.ok(box.minLat < 16.5 && box.maxLat > 16.5);
    assert.ok(box.minLng < 80.6 && box.maxLng > 80.6);
  });

  it('returns future ETA for active orders and null for terminal orders', () => {
    const now = new Date();
    const eta = calculateEta({
      orderStatus: 'READY',
      restaurantLat: 16.5,
      restaurantLng: 80.6,
      riderLat: 16.505,
      riderLng: 80.605,
      deliveryLat: 16.52,
      deliveryLng: 80.62,
      now,
    });
    assert.ok(eta instanceof Date && eta.getTime() > now.getTime());

    assert.equal(
      calculateEta({
        orderStatus: 'DELIVERED',
        restaurantLat: 16.5,
        restaurantLng: 80.6,
        now,
      }),
      null
    );
  });
});

describe('Order State Machine', () => {
  it('permits valid lifecycle transitions', () => {
    assert.equal(isValidTransition('PLACED', 'ACCEPTED'), true);
    assert.equal(isValidTransition('ACCEPTED', 'READY'), true);
    assert.equal(isValidTransition('READY', 'PICKED_UP'), true);
    assert.equal(isValidTransition('PICKED_UP', 'DELIVERED'), true);
    assert.equal(isValidTransition('PLACED', 'CANCELLED'), true);
  });

  it('rejects invalid transitions', () => {
    assert.equal(isValidTransition('PLACED', 'DELIVERED'), false);
    assert.equal(isValidTransition('PLACED', 'READY'), false);
    assert.equal(isValidTransition('DELIVERED', 'CANCELLED'), false);
    assert.equal(isValidTransition('CANCELLED', 'ACCEPTED'), false);
    assert.equal(isValidTransition('PICKED_UP', 'CANCELLED'), false);
  });
});

describe('Webhook Signature Verification', () => {
  it('parses valid X-Signature header', () => {
    const parsed = parseSignatureHeader('t=1700000000,v1=abcdef1234');
    assert.equal(parsed.timestamp, 1700000000);
    assert.equal(parsed.signature, 'abcdef1234');
    assert.equal(parseSignatureHeader('bad-header'), null);
  });

  it('verifies valid signature and rejects tampered payload or expired timestamp', () => {
    const rawBody = Buffer.from('{"id":"evt-1","type":"payment.succeeded","data":{"order_id":"123","amount":100}}');
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(env.WEBHOOK_SECRET, ts, rawBody);

    assert.doesNotThrow(() => verifyWebhookSignature(rawBody, `t=${ts},v1=${sig}`));

    assert.throws(
      () => verifyWebhookSignature(Buffer.from('{"tampered":true}'), `t=${ts},v1=${sig}`),
      /Invalid webhook signature/
    );

    const oldTs = ts - 3600;
    const oldSig = computeWebhookSignature(env.WEBHOOK_SECRET, oldTs, rawBody);
    assert.throws(
      () => verifyWebhookSignature(rawBody, `t=${oldTs},v1=${oldSig}`),
      /outside tolerance/
    );
  });
});

describe('AI Support Delay Classifier', () => {
  it('classifies awaiting payment, prep delay, searching rider, and delivered states', () => {
    const now = new Date();
    assert.equal(
      toolClassifyDelay({ status: 'PLACED', paymentStatus: 'PENDING' }, now).code,
      'AWAITING_PAYMENT'
    );
    assert.equal(
      toolClassifyDelay(
        {
          status: 'ACCEPTED',
          paymentStatus: 'PAID',
          acceptedAt: new Date(now.getTime() - 25 * 60 * 1000),
          restaurant: { name: 'Spice Hub', avgPrepMinutes: 15 },
        },
        now
      ).code,
      'RESTAURANT_PREP_DELAY'
    );
    assert.equal(
      toolClassifyDelay(
        {
          status: 'READY',
          paymentStatus: 'PAID',
          riderId: null,
          readyAt: new Date(now.getTime() - 4 * 60 * 1000),
          offers: [{ status: 'REJECTED' }],
        },
        now
      ).code,
      'DISPATCH_SEARCHING_RIDER'
    );
    assert.equal(
      toolClassifyDelay({ status: 'DELIVERED', paymentStatus: 'PAID' }, now).code,
      'DELIVERED'
    );
  });
});

describe('Logger Secret Redaction', () => {
  it('redacts sensitive fields recursively', () => {
    const cleaned = sanitize({
      email: 'a@b.com',
      password: 'secret',
      nested: { token: 'jwt-123', apiKey: 'sk-abc', safe: 'ok' },
    });
    assert.equal(cleaned.email, 'a@b.com');
    assert.equal(cleaned.password, '[REDACTED]');
    assert.equal(cleaned.nested.token, '[REDACTED]');
    assert.equal(cleaned.nested.apiKey, '[REDACTED]');
    assert.equal(cleaned.nested.safe, 'ok');
  });
});
