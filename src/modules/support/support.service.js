const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { logger } = require('../../utils/logger');
const { isRiderOnline } = require('../riders/rider.service');

/**
 * Tool 1: Fetch a specific order belonging ONLY to the authenticated customer.
 */
async function toolGetCustomerOrder(customerId, orderId) {
  return prisma.order.findFirst({
    where: { id: orderId, customerId },
    include: {
      restaurant: { select: { name: true, avgPrepMinutes: true, lat: true, lng: true } },
      rider: {
        select: {
          id: true,
          lat: true,
          lng: true,
          lastLocationAt: true,
          user: { select: { name: true } },
        },
      },
      paymentEvents: {
        orderBy: { processedAt: 'desc' },
        take: 3,
        select: { eventId: true, eventType: true, status: true, amountPaise: true, processedAt: true },
      },
      offers: {
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, status: true, expiresAt: true, attemptNumber: true },
      },
    },
  });
}

/**
 * Tool 2: Fetch recent orders belonging ONLY to the authenticated customer.
 */
async function toolGetRecentOrders(customerId, limit = 5) {
  return prisma.order.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      restaurant: { select: { name: true, avgPrepMinutes: true } },
      rider: {
        select: {
          id: true,
          lat: true,
          lng: true,
          lastLocationAt: true,
          user: { select: { name: true } },
        },
      },
      paymentEvents: {
        orderBy: { processedAt: 'desc' },
        take: 2,
        select: { eventType: true, status: true, processedAt: true },
      },
      offers: {
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { status: true, attemptNumber: true },
      },
    },
  });
}

/**
 * Tool 3: Deterministic delay reason classifier grounded strictly in database timestamps.
 */
function toolClassifyDelay(order, now = new Date()) {
  if (!order) return { code: 'UNKNOWN', summary: 'No order data available.' };

  if (order.status === 'DELIVERED') {
    return { code: 'DELIVERED', summary: 'Your order has already been delivered.' };
  }
  if (order.status === 'CANCELLED') {
    return {
      code: 'CANCELLED',
      summary: order.cancelReason
        ? `Your order was cancelled (${order.cancelReason}).`
        : 'Your order was cancelled.',
    };
  }
  if (order.paymentStatus !== 'PAID') {
    return {
      code: 'AWAITING_PAYMENT',
      summary: `Payment has not been confirmed yet (payment status: ${order.paymentStatus}). The restaurant cannot begin preparation until payment succeeds.`,
    };
  }

  const minutesSince = (ts) => (ts ? Math.floor((now.getTime() - new Date(ts).getTime()) / 60000) : 0);

  if (order.status === 'PLACED') {
    const mins = minutesSince(order.placedAt);
    return mins > 5
      ? {
          code: 'RESTAURANT_ACCEPTANCE_DELAY',
          summary: `Payment is confirmed, and the order has been waiting ${mins} minutes for ${order.restaurant?.name || 'the restaurant'} to accept it.`,
        }
      : {
          code: 'AWAITING_RESTAURANT_ACCEPTANCE',
          summary: `Payment is confirmed and we are waiting for ${order.restaurant?.name || 'the restaurant'} to accept your order.`,
        };
  }

  if (order.status === 'ACCEPTED') {
    const mins = minutesSince(order.acceptedAt || order.placedAt);
    const prepLimit = order.restaurant?.avgPrepMinutes || 15;
    if (mins > prepLimit) {
      return {
        code: 'RESTAURANT_PREP_DELAY',
        summary: `${order.restaurant?.name || 'The restaurant'} has been preparing your order for ${mins} minutes (typical prep time: ${prepLimit} minutes).`,
      };
    }
    return {
      code: 'PREPARING',
      summary: `${order.restaurant?.name || 'The restaurant'} is currently preparing your order (${mins} min elapsed, typical prep: ${prepLimit} min).`,
    };
  }

  if (order.status === 'READY' && !order.riderId) {
    const waitMins = minutesSince(order.readyAt || order.updatedAt);
    const rejectedOrExpired = (order.offers || []).filter(
      (o) => o.status === 'REJECTED' || o.status === 'EXPIRED'
    ).length;
    return {
      code: 'DISPATCH_SEARCHING_RIDER',
      summary:
        rejectedOrExpired > 0
          ? `Your food is ready at ${order.restaurant?.name || 'the restaurant'}, and we are searching for a nearby rider (${rejectedOrExpired} previous offer(s) expired or were declined; waiting ${waitMins} min).`
          : `Your food is ready at ${order.restaurant?.name || 'the restaurant'} and we are assigning the nearest available rider (waiting ${waitMins} min).`,
    };
  }

  if (order.status === 'READY' && order.riderId) {
    const online = order.rider ? isRiderOnline(order.rider, now) : false;
    if (!online) {
      return {
        code: 'RIDER_GPS_STALE',
        summary: 'A rider is assigned, but their latest location ping is stale (over 60 seconds old).',
      };
    }
    return {
      code: 'RIDER_EN_ROUTE_TO_RESTAURANT',
      summary: `Rider ${order.rider?.user?.name || 'assigned'} is heading to ${order.restaurant?.name || 'the restaurant'} to pick up your order.`,
    };
  }

  if (order.status === 'PICKED_UP') {
    const online = order.rider ? isRiderOnline(order.rider, now) : false;
    const transitMins = minutesSince(order.pickedUpAt || order.updatedAt);
    if (!online) {
      return {
        code: 'RIDER_GPS_STALE',
        summary: `Your order was picked up ${transitMins} minutes ago, though the rider's GPS signal has not updated recently.`,
      };
    }
    return {
      code: 'OUT_FOR_DELIVERY',
      summary: `Your order is on the way with rider ${order.rider?.user?.name || 'assigned'} (${transitMins} min in transit).`,
    };
  }

  return { code: 'IN_PROGRESS', summary: `Order status is currently ${order.status}.` };
}

function formatMoney(paise) {
  return `INR ${(paise / 100).toFixed(2)}`;
}

function buildRuleBasedAnswer(question, order, delay) {
  const q = question.toLowerCase();
  const orderRef = `order ${order.id}`;
  const etaText = order.estimatedDeliveryAt
    ? new Date(order.estimatedDeliveryAt).toISOString()
    : 'currently unavailable';
  const locText =
    order.rider && order.rider.lat !== null && order.rider.lng !== null
      ? `(${order.rider.lat.toFixed(5)}, ${order.rider.lng.toFixed(5)})`
      : 'unavailable (no rider location reported yet)';

  if (/pay|paid|payment|charge|refund|receipt/.test(q)) {
    return `For ${orderRef}, payment status is ${order.paymentStatus} for ${formatMoney(order.amountPaise)}. Current order status is ${order.status}.`;
  }

  if (/delay|late|slow|taking|why|long/.test(q)) {
    return `Delay check for ${orderRef}: ${delay.summary} Current status: ${order.status}. Estimated delivery time: ${etaText}.`;
  }

  if (/eta|time|arrive|when|reach/.test(q)) {
    return `For ${orderRef}, current status is ${order.status}. Estimated delivery time: ${etaText}.`;
  }

  if (/where|location|track|rider/.test(q)) {
    const riderName = order.rider?.user?.name || 'not yet assigned';
    return `For ${orderRef} (${order.status}), rider: ${riderName}, latest location: ${locText}. Estimated delivery time: ${etaText}.`;
  }

  return `Status update for ${orderRef} from ${order.restaurant?.name || 'the restaurant'}: order status is ${order.status}, payment status is ${order.paymentStatus} (${formatMoney(order.amountPaise)}), estimated delivery time: ${etaText}. ${delay.summary}`;
}

/**
 * Optional LLM integration using OpenAI-compatible Chat Completions API.
 * Strictly passes tool outputs as grounding context so the model never hallucinates.
 */
async function callLlmWithGroundedContext(question, order, delay) {
  if (!env.AI_API_KEY) return null;

  const groundedContext = {
    order_id: order.id,
    restaurant: order.restaurant?.name || null,
    status: order.status,
    payment_status: order.paymentStatus,
    amount_paise: order.amountPaise,
    amount_formatted: formatMoney(order.amountPaise),
    estimated_delivery_at: order.estimatedDeliveryAt
      ? new Date(order.estimatedDeliveryAt).toISOString()
      : null,
    rider_assigned: Boolean(order.riderId),
    rider_name: order.rider?.user?.name || null,
    rider_location:
      order.rider && order.rider.lat !== null && order.rider.lng !== null
        ? { lat: order.rider.lat, lng: order.rider.lng, updatedAt: order.rider.lastLocationAt }
        : null,
    delay_classification: delay,
  };

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.AI_MODEL,
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato Live customer support. Answer concisely using ONLY the provided verified database JSON. Never invent order status, payment status, rider location, or ETA. If a field is null, explicitly say it is unavailable.',
          },
          {
            role: 'user',
            content: `Customer question: ${question}\n\nVerified order data:\n${JSON.stringify(groundedContext)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      logger.warn('External AI provider returned non-OK status; falling back to rule-based engine', {
        status: response.status,
      });
      return null;
    }

    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    logger.warn('External AI provider failed; falling back to rule-based engine', {
      error: err.message,
    });
    return null;
  }
}

/**
 * Answers a customer support question using real PostgreSQL data via internal tools.
 * Never exposes another customer's order.
 */
async function askSupport(user, { question, orderId }) {
  const toolsUsed = [];
  let order = null;

  if (orderId) {
    toolsUsed.push('get_customer_order');
    order = await toolGetCustomerOrder(user.id, orderId);
    if (!order) {
      return {
        answer:
          'I could not find that order on your account. Please verify the order ID or ask about your most recent order.',
        order: null,
        delayReason: null,
        toolsUsed,
        provider: 'rule-based-grounded',
      };
    }
  } else {
    toolsUsed.push('get_recent_customer_orders');
    const orders = await toolGetRecentOrders(user.id, 1);
    order = orders[0] || null;
    if (!order) {
      return {
        answer:
          'You do not have any orders on your account yet, so I cannot provide status, payment, or delivery details.',
        order: null,
        delayReason: null,
        toolsUsed,
        provider: 'rule-based-grounded',
      };
    }
  }

  toolsUsed.push('classify_delay_reason');
  const delay = toolClassifyDelay(order);

  const llmAnswer = await callLlmWithGroundedContext(question, order, delay);
  const answer = llmAnswer || buildRuleBasedAnswer(question, order, delay);

  return {
    answer,
    delayReason: delay,
    toolsUsed,
    provider: llmAnswer ? `llm:${env.AI_MODEL}` : 'rule-based-grounded',
    order: {
      id: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      amountPaise: order.amountPaise,
      restaurant: order.restaurant?.name || null,
      estimatedDeliveryAt: order.estimatedDeliveryAt,
      riderAssigned: Boolean(order.riderId),
      riderLocation:
        order.rider && order.rider.lat !== null && order.rider.lng !== null
          ? {
              lat: order.rider.lat,
              lng: order.rider.lng,
              updatedAt: order.rider.lastLocationAt,
            }
          : null,
    },
  };
}

module.exports = {
  askSupport,
  toolClassifyDelay,
  buildRuleBasedAnswer,
};
