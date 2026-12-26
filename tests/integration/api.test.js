const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.EVAL_MODE = 'true';

const { app } = require('../../src/app');
const { prisma, disconnectDatabase } = require('../../src/db/prisma');
const { env } = require('../../src/config/env');
const { computeWebhookSignature } = require('../../src/modules/payments/payment.service');
const { drainDueJobs } = require('../../src/modules/dispatch/dispatch.worker');

function signWebhook(rawBody, { timestamp = Math.floor(Date.now() / 1000), secret = env.WEBHOOK_SECRET } = {}) {
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${sig}`;
}

describe('Tomato Live API Integration & Concurrency Tests', () => {
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrderIds = [];
  const createdUserEmails = [];

  let customerToken;
  let customer2Token;
  let restaurant;
  let restaurantToken;
  let riders = [];

  before(async () => {
    const email1 = `test-cust-1-${suffix}@tomato.local`;
    const email2 = `test-cust-2-${suffix}@tomato.local`;
    createdUserEmails.push(email1, email2);

    const reg1 = await request(app)
      .post('/api/auth/register')
      .send({ email: email1, password: 'Password123!', name: 'Test Customer 1' });
    assert.equal(reg1.status, 201);
    assert.equal(reg1.body.user.role, 'CUSTOMER');
    assert.equal(reg1.body.user.passwordHash, undefined);
    customerToken = reg1.body.token;

    const reg2 = await request(app)
      .post('/api/auth/register')
      .send({ email: email2, password: 'Password123!', name: 'Test Customer 2' });
    assert.equal(reg2.status, 201);
    customer2Token = reg2.body.token;

    // Create restaurant + 4 riders via eval endpoint
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        restaurants: 1,
        riders: 4,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 1,
      });
    assert.equal(evalRes.status, 201);
    restaurant = evalRes.body.restaurants[0];
    restaurantToken = restaurant.token;
    riders = evalRes.body.riders;

    createdUserEmails.push(
      restaurant.email,
      ...evalRes.body.customers.map((c) => c.email),
      ...riders.map((r) => r.email)
    );
  });

  after(async () => {
    // Cleanup all test records
    if (createdOrderIds.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    }
    await prisma.user.deleteMany({ where: { email: { in: createdUserEmails } } });
    await disconnectDatabase();
  });

  it('1. Health checks and OpenAPI docs are served', async () => {
    const h = await request(app).get('/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.status, 'ok');

    const dbh = await request(app).get('/health/db');
    assert.equal(dbh.status, 200);
    assert.equal(dbh.body.database, 'ok');

    const docs = await request(app).get('/docs/openapi.json');
    assert.equal(docs.status, 200);
    assert.equal(docs.body.openapi, '3.0.3');
  });

  it('2. Auth handles missing body cleanly, login works, /me works, password hash never exposed', async () => {
    const emptyRes = await request(app).post('/api/auth/login');
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.body.success, false);
    assert.equal(emptyRes.body.message, 'Invalid login data');
    assert.ok(emptyRes.body.errors.fieldErrors.email);
    assert.ok(emptyRes.body.errors.fieldErrors.password);

    const email = `test-cust-1-${suffix}@tomato.local`;
    const badLogin = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword!' });
    assert.equal(badLogin.status, 401);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'Password123!' });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.body.token);
    assert.equal(loginRes.body.user.passwordHash, undefined);
    assert.equal(loginRes.body.user.password, undefined);

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.token}`);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.email, email);

    const unauthMe = await request(app).get('/api/auth/me');
    assert.equal(unauthMe.status, 401);
  });

  it('3. Role-based authorization blocks unauthorized endpoints', async () => {
    const adminList = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${customerToken}`);
    assert.equal(adminList.status, 403);

    const custLoc = await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: 16.5, lng: 80.6 });
    assert.equal(custLoc.status, 403);

    const wrongRiderLoc = await request(app)
      .post(`/api/riders/${riders[1].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 16.5, lng: 80.6 });
    assert.equal(wrongRiderLoc.status, 403);
  });

  it('4. Order creation enforces Idempotency-Key even under concurrent requests', async () => {
    const key = `idem-test-${suffix}`;
    const payload = {
      restaurant_id: restaurant.id,
      amount_paise: 25000,
      delivery_lat: 16.512,
      delivery_lng: 80.612,
      items: [{ name: 'Masala Dosa', quantity: 2, unit_price_paise: 12500 }],
    };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', key)
          .send(payload)
      )
    );

    const uniqueOrderIds = new Set(responses.map((r) => r.body.order_id));
    assert.equal(uniqueOrderIds.size, 1, 'Expected all concurrent retries to yield the same order ID');
    const orderId = [...uniqueOrderIds][0];
    createdOrderIds.push(orderId);

    // Another customer cannot read this order
    const crossRead = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${customer2Token}`);
    assert.equal(crossRead.status, 403);
  });

  it('5. Payment webhook verifies exact HMAC, blocks amount mismatch, blocks unpaid transition, and is idempotent', async () => {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurant_id: restaurant.id,
        amount_paise: 32000,
        delivery_lat: 16.515,
        delivery_lng: 80.615,
      });
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order_id;
    createdOrderIds.push(orderId);

    // Cannot accept before payment succeeds
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    assert.equal(unpaidAccept.status, 409);
    assert.equal(unpaidAccept.body.code, 'PAYMENT_REQUIRED');

    // Invalid signature rejected
    const rawBody = JSON.stringify({
      id: `evt-pay-${suffix}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 32000 },
    });
    const badSigRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(rawBody, { secret: 'wrong_secret' }))
      .send(rawBody);
    assert.equal(badSigRes.status, 401);

    // Wrong amount rejected
    const wrongAmtBody = JSON.stringify({
      id: `evt-wrong-amt-${suffix}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const wrongAmtRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(wrongAmtBody))
      .send(wrongAmtBody);
    assert.equal(wrongAmtRes.status, 400);
    assert.equal(wrongAmtRes.body.code, 'AMOUNT_MISMATCH');

    // Valid webhook succeeds
    const okRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(rawBody))
      .send(rawBody);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.duplicate, false);
    assert.equal(okRes.body.paymentStatus, 'PAID');

    // Replay same event ID concurrently -> strictly deduplicated
    const replayResponses = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhook(rawBody))
          .send(rawBody)
      )
    );
    for (const rr of replayResponses) {
      assert.equal(rr.status, 200);
      assert.equal(rr.body.duplicate, true);
    }

    const eventCount = await prisma.paymentEvent.count({
      where: { eventId: `evt-pay-${suffix}` },
    });
    assert.equal(eventCount, 1);

    // Invalid state transition blocked (PLACED -> DELIVERED)
    const invalidTrans = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'DELIVERED' });
    assert.equal(invalidTrans.status, 409);
  });

  it('6. Dispatch skips offline riders, picks nearest online rider, handles rejection & expiry redispatch', async () => {
    const rFar = riders[0];
    const rNearest = riders[1];
    const rSecond = riders[2];
    const rOffline = riders[3];

    // Place rOffline right on top of the restaurant, then mark its heartbeat 90s stale (>60s)
    await prisma.rider.update({
      where: { id: rOffline.id },
      data: {
        lat: restaurant.lat,
        lng: restaurant.lng,
        lastLocationAt: new Date(Date.now() - 90 * 1000),
      },
    });

    // Update online riders via API with valid coords
    await request(app)
      .post(`/api/riders/${rFar.id}/location`)
      .set('Authorization', `Bearer ${rFar.token}`)
      .send({ lat: restaurant.lat + 0.05, lng: restaurant.lng + 0.05 });

    await request(app)
      .post(`/api/riders/${rNearest.id}/location`)
      .set('Authorization', `Bearer ${rNearest.token}`)
      .send({ lat: restaurant.lat + 0.002, lng: restaurant.lng + 0.002 });

    await request(app)
      .post(`/api/riders/${rSecond.id}/location`)
      .set('Authorization', `Bearer ${rSecond.token}`)
      .send({ lat: restaurant.lat + 0.01, lng: restaurant.lng + 0.01 });

    // Invalid lat rejected
    const badLoc = await request(app)
      .post(`/api/riders/${rNearest.id}/location`)
      .set('Authorization', `Bearer ${rNearest.token}`)
      .send({ lat: 120, lng: 80.6 });
    assert.equal(badLoc.status, 400);

    // Create, pay, accept, and mark READY
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurant_id: restaurant.id,
        amount_paise: 18000,
        delivery_lat: restaurant.lat + 0.02,
        delivery_lng: restaurant.lng + 0.02,
      });
    const orderId = createRes.body.order_id;
    createdOrderIds.push(orderId);

    const payBody = JSON.stringify({
      id: `evt-disp-${suffix}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 18000 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.body.dispatchQueued, true);

    await drainDueJobs();

    // Verify offline rider did NOT get offer, nearest online rider DID
    const offlineOffers = await request(app)
      .get(`/api/riders/${rOffline.id}/offers`)
      .set('Authorization', `Bearer ${rOffline.token}`);
    assert.equal(offlineOffers.body.offers.length, 0);

    const nearestOffers = await request(app)
      .get(`/api/riders/${rNearest.id}/offers`)
      .set('Authorization', `Bearer ${rNearest.token}`);
    assert.equal(nearestOffers.body.offers.length, 1);
    const firstOfferId = nearestOffers.body.offers[0].offer_id;
    assert.equal(nearestOffers.body.offers[0].order_id, orderId);

    // Wrong rider cannot accept someone else's offer
    const wrongAccept = await request(app)
      .post(`/api/riders/${rSecond.id}/offers/${firstOfferId}/accept`)
      .set('Authorization', `Bearer ${rSecond.token}`);
    assert.equal(wrongAccept.status, 403);

    // Simulate offer expiry -> accept returns 410 Gone and queues redispatch
    await prisma.deliveryOffer.update({
      where: { id: firstOfferId },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });
    const expiredAccept = await request(app)
      .post(`/api/riders/${rNearest.id}/offers/${firstOfferId}/accept`)
      .set('Authorization', `Bearer ${rNearest.token}`);
    assert.equal(expiredAccept.status, 410);
    assert.equal(expiredAccept.body.code, 'OFFER_EXPIRED');

    await drainDueJobs();

    // Next nearest rider (rSecond) receives the redispatched offer!
    const secondOffers = await request(app)
      .get(`/api/riders/${rSecond.id}/offers`)
      .set('Authorization', `Bearer ${rSecond.token}`);
    assert.equal(secondOffers.body.offers.length, 1);
    const secondOfferId = secondOffers.body.offers[0].offer_id;

    // Concurrent accept storm: 8 simultaneous accept requests for the SAME offer
    const acceptStorm = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post(`/api/riders/${rSecond.id}/offers/${secondOfferId}/accept`)
          .set('Authorization', `Bearer ${rSecond.token}`)
      )
    );
    const winners = acceptStorm.filter((r) => r.status === 200);
    const conflicts = acceptStorm.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, 'EXACTLY one concurrent accept must win');
    assert.equal(conflicts.length, 7);

    // Tracking snapshot + cross-customer protection
    const trackOk = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${customerToken}`);
    assert.equal(trackOk.status, 200);
    assert.equal(trackOk.body.tracking.rider.id, rSecond.id);
    assert.ok(trackOk.body.tracking.estimated_delivery_at);

    const trackForbidden = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${customer2Token}`);
    assert.equal(trackForbidden.status, 403);

    // Grounded AI Support returns real status, payment, and location without cross-tenant leak
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ question: 'Where is my order and has payment been received?', order_id: orderId });
    assert.equal(supportRes.status, 200);
    assert.equal(supportRes.body.order.status, 'READY');
    assert.equal(supportRes.body.order.paymentStatus, 'PAID');
    assert.match(supportRes.body.answer, /READY/);

    const supportLeak = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer2Token}`)
      .send({ question: 'Where is my order?', order_id: orderId });
    assert.equal(supportLeak.status, 200);
    assert.equal(supportLeak.body.order, null);

    // Complete delivery -> releases rider capacity back to 0!
    const pickUp = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rSecond.token}`)
      .send({ status: 'PICKED_UP' });
    assert.equal(pickUp.status, 200);

    const deliver = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rSecond.token}`)
      .send({ status: 'DELIVERED' });
    assert.equal(deliver.status, 200);

    const riderAfter = await prisma.rider.findUnique({ where: { id: rSecond.id } });
    assert.equal(riderAfter.activeDeliveries, 0);
  });

  it('7. Concurrent capacity race: rider with maxCapacity=1 cannot accept two orders simultaneously', async () => {
    const targetRider = riders[1]; // capacity = 1, active = 0

    // Create two paid READY orders
    const twoOrders = [];
    for (let i = 0; i < 2; i += 1) {
      const o = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ restaurant_id: restaurant.id, amount_paise: 15000 + i * 100 });
      const oid = o.body.order_id;
      createdOrderIds.push(oid);

      const payBody = JSON.stringify({
        id: `evt-cap-${suffix}-${i}`,
        type: 'payment.succeeded',
        data: { order_id: oid, amount: 15000 + i * 100 },
      });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(payBody))
        .send(payBody);

      await request(app)
        .post(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'READY' });

      const offer = await prisma.deliveryOffer.create({
        data: {
          orderId: oid,
          riderId: targetRider.id,
          status: 'PENDING',
          distanceKm: 0.5,
          attemptNumber: 1,
          expiresAt: new Date(Date.now() + 30000),
        },
      });
      twoOrders.push({ orderId: oid, offerId: offer.id });
    }

    // Fire both accepts at the exact same instant
    const results = await Promise.all(
      twoOrders.map((item) =>
        request(app)
          .post(`/api/riders/${targetRider.id}/offers/${item.offerId}/accept`)
          .set('Authorization', `Bearer ${targetRider.token}`)
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    assert.equal(okCount, 1, 'Rider with capacity=1 must accept exactly 1 order');
    assert.equal(conflictCount, 1, 'Second concurrent accept must be rejected with 409');

    const freshRider = await prisma.rider.findUnique({ where: { id: targetRider.id } });
    assert.equal(freshRider.activeDeliveries, 1);
  });

  it('8. SSE real-time tracking stream delivers live rider GPS update', async () => {
    const order = await prisma.order.findFirst({
      where: { id: { in: createdOrderIds.slice(-2) }, riderId: { not: null } },
    });
    assert.ok(order);
    const orderId = order.id;
    const assignedRider = riders.find((r) => r.id === order.riderId);
    assert.ok(assignedRider);

    // Start ephemeral HTTP server for streaming SSE test
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const receivedEvents = [];
      await new Promise((resolve, reject) => {
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: `/api/orders/${orderId}/track?stream=true`,
            headers: {
              Authorization: `Bearer ${customerToken}`,
              Accept: 'text/event-stream',
            },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.setEncoding('utf8');
            let buffer = '';
            res.on('data', async (chunk) => {
              buffer += chunk;
              if (buffer.includes('event: snapshot') && receivedEvents.length === 0) {
                receivedEvents.push('snapshot');
                // Push a live rider GPS update
                await request(app)
                  .post(`/api/riders/${assignedRider.id}/location`)
                  .set('Authorization', `Bearer ${assignedRider.token}`)
                  .send({ lat: 16.5111, lng: 80.6222 });
              }
              if (buffer.includes('event: rider.location') && buffer.includes('16.5111')) {
                receivedEvents.push('rider.location');
                req.destroy();
                resolve();
              }
            });
            res.on('error', () => {});
          }
        );
        req.on('error', (err) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
        setTimeout(() => {
          req.destroy();
          reject(new Error(`Timed out waiting for SSE rider.location event (got: ${receivedEvents.join(', ')})`));
        }, 5000);
      });

      assert.deepEqual(receivedEvents, ['snapshot', 'rider.location']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
