const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { ApiError } = require('../../utils/ApiError');
const { emitOrderUpdate } = require('../tracking/tracking.events');

/**
 * Parses X-Signature header of format: t=<unix_seconds>,v1=<hex_hmac_sha256>
 */
function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    return null;
  }

  const parts = {};
  for (const segment of headerValue.split(',')) {
    const [k, v] = segment.trim().split('=');
    if (k && v) {
      parts[k.trim()] = v.trim();
    }
  }

  if (!parts.t || !parts.v1 || !/^\d+$/.test(parts.t) || !/^[a-f0-9]+$/i.test(parts.v1)) {
    return null;
  }

  return {
    timestamp: Number(parts.t),
    signature: parts.v1.toLowerCase(),
  };
}

/**
 * Computes HMAC-SHA256(secret, "<t>.<rawBody>")
 */
function computeWebhookSignature(secret, timestamp, rawBody) {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${bodyStr}`, 'utf8')
    .digest('hex');
}

/**
 * Verifies X-Signature header against exact raw request body using timing-safe comparison.
 */
function verifyWebhookSignature(rawBody, signatureHeader) {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw ApiError.unauthorized(
      'Missing or malformed X-Signature header (expected t=<unix>,v1=<hex>)',
      'INVALID_SIGNATURE_HEADER'
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw ApiError.unauthorized(
      'Webhook timestamp outside tolerance window',
      'SIGNATURE_TIMESTAMP_EXPIRED'
    );
  }

  const expectedHex = computeWebhookSignature(env.WEBHOOK_SECRET, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signature, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw ApiError.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }

  return parsed;
}

/**
 * Processes a verified payment webhook event idempotently.
 * - Deduplicates strictly via unique PaymentEvent.eventId
 * - Validates payment amount against order.amountPaise (integer paise)
 * - Marks order PAID only on verified payment.succeeded with exact amount
 */
async function processPaymentWebhook(rawBody, signatureHeader) {
  const { timestamp } = verifyWebhookSignature(rawBody, signatureHeader);

  let payload;
  try {
    const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    payload = JSON.parse(rawStr);
  } catch (_err) {
    throw ApiError.badRequest('Malformed JSON in webhook payload', null, 'INVALID_JSON');
  }

  const eventId = payload?.id;
  const eventType = payload?.type;
  const orderId = payload?.data?.order_id || payload?.data?.orderId;
  const amount = payload?.data?.amount;

  if (!eventId || typeof eventId !== 'string') {
    throw ApiError.badRequest('Webhook event id is required');
  }
  if (!eventType || typeof eventType !== 'string') {
    throw ApiError.badRequest('Webhook event type is required');
  }
  if (!orderId || typeof orderId !== 'string') {
    throw ApiError.badRequest('Webhook data.order_id is required');
  }
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0) {
    throw ApiError.badRequest('Webhook data.amount must be a non-negative integer (paise)');
  }

  // Fast pre-check for duplicate event
  const existingEvent = await prisma.paymentEvent.findUnique({
    where: { eventId },
    select: { id: true, status: true, orderId: true, eventType: true },
  });
  if (existingEvent) {
    return {
      duplicate: true,
      eventId,
      status: existingEvent.status,
      orderId: existingEvent.orderId,
    };
  }

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, amountPaise: true, paymentStatus: true, status: true },
      });

      if (!order) {
        throw ApiError.notFound('Order referenced by webhook not found', 'ORDER_NOT_FOUND');
      }

      if (eventType === 'payment.succeeded') {
        if (amount !== order.amountPaise) {
          await tx.paymentEvent.create({
            data: {
              eventId,
              orderId: order.id,
              eventType,
              amountPaise: amount,
              status: 'REJECTED_AMOUNT_MISMATCH',
              rawPayload: payload,
              signatureTimestamp: timestamp,
            },
          });

          return {
            duplicate: false,
            eventId,
            status: 'REJECTED_AMOUNT_MISMATCH',
            orderId: order.id,
            expectedAmount: order.amountPaise,
            receivedAmount: amount,
          };
        }

        await tx.paymentEvent.create({
          data: {
            eventId,
            orderId: order.id,
            eventType,
            amountPaise: amount,
            status: 'PROCESSED',
            rawPayload: payload,
            signatureTimestamp: timestamp,
          },
        });

        // Conditional update prevents overwriting already-refunded/paid state unnecessarily
        if (order.paymentStatus !== 'PAID' && order.paymentStatus !== 'REFUNDED') {
          await tx.order.update({
            where: { id: order.id },
            data: { paymentStatus: 'PAID' },
          });

          await tx.orderStatusHistory.create({
            data: {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: order.status,
              actorRole: 'PAYMENT_WEBHOOK',
              note: `Payment verified via webhook event ${eventId} (${amount} paise)`,
            },
          });
        }

        return {
          duplicate: false,
          eventId,
          status: 'PROCESSED',
          orderId: order.id,
          paymentStatus: 'PAID',
        };
      }

      if (eventType === 'payment.failed') {
        await tx.paymentEvent.create({
          data: {
            eventId,
            orderId: order.id,
            eventType,
            amountPaise: amount,
            status: 'PROCESSED',
            rawPayload: payload,
            signatureTimestamp: timestamp,
          },
        });

        if (order.paymentStatus === 'PENDING') {
          await tx.order.update({
            where: { id: order.id },
            data: { paymentStatus: 'FAILED' },
          });
        }

        return {
          duplicate: false,
          eventId,
          status: 'PROCESSED',
          orderId: order.id,
          paymentStatus: order.paymentStatus === 'PAID' ? 'PAID' : 'FAILED',
        };
      }

      // Unknown event types are recorded safely and ignored
      await tx.paymentEvent.create({
        data: {
          eventId,
          orderId: order.id,
          eventType,
          amountPaise: amount,
          status: 'IGNORED',
          rawPayload: payload,
          signatureTimestamp: timestamp,
        },
      });

      return {
        duplicate: false,
        eventId,
        status: 'IGNORED',
        orderId: order.id,
      };
    });
  } catch (err) {
    // Handle concurrent duplicate webhook deliveries hitting unique constraint
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return {
        duplicate: true,
        eventId,
        status: 'ALREADY_PROCESSED',
        orderId,
      };
    }
    throw err;
  }

  if (result.status === 'REJECTED_AMOUNT_MISMATCH') {
    throw ApiError.badRequest(
      `Payment amount mismatch: expected ${result.expectedAmount} paise, received ${result.receivedAmount} paise`,
      null,
      'AMOUNT_MISMATCH'
    );
  }

  if (!result.duplicate && result.paymentStatus) {
    emitOrderUpdate(result.orderId, {
      event: 'order.payment',
      paymentStatus: result.paymentStatus,
    });
  }

  return result;
}

module.exports = {
  parseSignatureHeader,
  computeWebhookSignature,
  verifyWebhookSignature,
  processPaymentWebhook,
};
