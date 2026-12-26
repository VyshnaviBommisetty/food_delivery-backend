/**
 * Tomato Live Load & Dispatch Simulator
 * Simulates 200 orders and 100 moving riders against the live database & dispatch worker,
 * then asserts all safety invariants (zero double assignments, zero capacity overruns).
 *
 * Usage:
 *   node scripts/simulator.js
 *   ORDERS=200 RIDERS=100 node scripts/simulator.js
 */
const crypto = require('crypto');
const { prisma, disconnectDatabase } = require('../src/db/prisma');
const { env } = require('../src/config/env');
const { hashPassword } = require('../src/modules/auth/auth.service');
const orderService = require('../src/modules/orders/order.service');
const paymentService = require('../src/modules/payments/payment.service');
const riderService = require('../src/modules/riders/rider.service');
const { drainDueJobs } = require('../src/modules/dispatch/dispatch.worker');

const NUM_ORDERS = Number(process.env.ORDERS || 200);
const NUM_RIDERS = Number(process.env.RIDERS || 100);
const NUM_RESTAURANTS = Number(process.env.RESTAURANTS || 10);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY || 3);
const CENTER_LAT = 16.5;
const CENTER_LNG = 80.6;

async function runSimulation() {
  const startAll = Date.now();
  const batchId = crypto.randomBytes(4).toString('hex');
  console.log(`\nStarting Tomato Live simulation: ${NUM_ORDERS} orders, ${NUM_RIDERS} moving riders, ${NUM_RESTAURANTS} restaurants (capacity=${RIDER_CAPACITY})`);

  const pwHash = await hashPassword('SimPass123!');
  const now = new Date();

  // 1. Seed restaurants
  const restaurants = [];
  for (let i = 0; i < NUM_RESTAURANTS; i += 1) {
    const owner = await prisma.user.create({
      data: {
        email: `sim-rest-${batchId}-${i}@tomato.local`,
        passwordHash: pwHash,
        name: `Sim Restaurant ${i + 1}`,
        role: 'RESTAURANT',
      },
    });
    const rest = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        name: `Sim Kitchen ${i + 1}`,
        lat: CENTER_LAT + (i % 5) * 0.008 - 0.016,
        lng: CENTER_LNG + Math.floor(i / 5) * 0.008 - 0.004,
      },
    });
    restaurants.push({ user: { ...owner, restaurant: rest }, restaurant: rest });
  }

  // 2. Seed customers (reuse 40 customers across 200 orders)
  const customers = [];
  for (let i = 0; i < 40; i += 1) {
    const user = await prisma.user.create({
      data: {
        email: `sim-cust-${batchId}-${i}@tomato.local`,
        passwordHash: pwHash,
        name: `Sim Customer ${i + 1}`,
        role: 'CUSTOMER',
      },
    });
    customers.push(user);
  }

  // 3. Seed 100 moving riders
  const riders = [];
  for (let i = 0; i < NUM_RIDERS; i += 1) {
    const user = await prisma.user.create({
      data: {
        email: `sim-rider-${batchId}-${i}@tomato.local`,
        passwordHash: pwHash,
        name: `Sim Rider ${i + 1}`,
        role: 'RIDER',
      },
    });
    const angle = (i / NUM_RIDERS) * 2 * Math.PI;
    const radius = 0.004 + (i % 10) * 0.003;
    const rider = await prisma.rider.create({
      data: {
        userId: user.id,
        isAvailable: true,
        lat: CENTER_LAT + Math.sin(angle) * radius,
        lng: CENTER_LNG + Math.cos(angle) * radius,
        lastLocationAt: now,
        maxCapacity: RIDER_CAPACITY,
        activeDeliveries: 0,
      },
    });
    riders.push({ user: { ...user, rider }, rider });
  }

  // 4. Simulate 100 riders sending concurrent GPS location pings
  const pingStart = Date.now();
  await Promise.all(
    riders.map((r, idx) =>
      riderService.updateLocation(r.user, r.rider.id, {
        lat: r.rider.lat + ((idx % 2 === 0 ? 1 : -1) * 0.0004),
        lng: r.rider.lng + ((idx % 3 === 0 ? 1 : -1) * 0.0004),
      })
    )
  );
  console.log(`  [1/5] ${NUM_RIDERS} rider location pings completed in ${Date.now() - pingStart}ms`);

  // 5. Place 200 orders concurrently, pay via signed webhook, mark ACCEPTED -> READY
  const orderStart = Date.now();
  const createdOrders = await Promise.all(
    Array.from({ length: NUM_ORDERS }, async (_, i) => {
      const cust = customers[i % customers.length];
      const restBundle = restaurants[i % restaurants.length];
      const amount = 15000 + (i % 20) * 1000;

      const { order } = await orderService.createOrder(
        cust,
        {
          restaurant_id: restBundle.restaurant.id,
          amount_paise: amount,
          delivery_lat: restBundle.restaurant.lat + 0.01,
          delivery_lng: restBundle.restaurant.lng + 0.01,
        },
        `sim-${batchId}-order-${i}`
      );

      // Signed payment webhook
      const rawBody = JSON.stringify({
        id: `sim-evt-${batchId}-${i}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = paymentService.computeWebhookSignature(env.WEBHOOK_SECRET, ts, rawBody);
      await paymentService.processPaymentWebhook(rawBody, `t=${ts},v1=${sig}`);

      // Transition PLACED -> ACCEPTED -> READY (queues async dispatch job)
      await orderService.updateOrderStatus(restBundle.user, order.id, 'ACCEPTED');
      await orderService.updateOrderStatus(restBundle.user, order.id, 'READY');
      return order;
    })
  );
  console.log(`  [2/5] ${createdOrders.length} orders created, paid, accepted & marked READY in ${Date.now() - orderStart}ms`);

  // 6. Drain dispatch queue & simulate riders accepting offers
  const dispatchStart = Date.now();
  let totalDrained = 0;
  let totalAccepted = 0;
  let rounds = 0;

  while (rounds < 20) {
    rounds += 1;
    const drained = await drainDueJobs(50);
    totalDrained += drained;

    const pendingOffers = await prisma.deliveryOffer.findMany({
      where: {
        status: 'PENDING',
        orderId: { in: createdOrders.map((o) => o.id) },
      },
      select: { id: true, riderId: true, orderId: true },
    });

    if (drained === 0 && pendingOffers.length === 0) break;

    const riderMap = new Map(riders.map((r) => [r.rider.id, r]));
    await Promise.allSettled(
      pendingOffers.map(async (offer) => {
        const rb = riderMap.get(offer.riderId);
        if (!rb) return;
        await riderService.acceptOffer(rb.user, rb.rider.id, offer.id);
        totalAccepted += 1;
      })
    );
  }
  console.log(`  [3/5] Dispatch drained ${totalDrained} jobs; ${totalAccepted}/${NUM_ORDERS} orders assigned in ${Date.now() - dispatchStart}ms (${rounds} rounds)`);

  // 7. Second wave of moving rider GPS pings
  await Promise.all(
    riders.map((r, idx) =>
      riderService.updateLocation(r.user, r.rider.id, {
        lat: r.rider.lat + ((idx % 2 === 0 ? 1 : -1) * 0.001),
        lng: r.rider.lng + ((idx % 3 === 0 ? 1 : -1) * 0.001),
      })
    )
  );
  console.log(`  [4/5] Second wave of ${NUM_RIDERS} moving rider pings complete`);

  // 8. Verify safety invariants directly against PostgreSQL
  const orderIds = createdOrders.map((o) => o.id);
  const riderIds = riders.map((r) => r.rider.id);

  const duplicateAssignments = await prisma.$queryRaw`
    SELECT order_id, COUNT(*)::int AS cnt
    FROM delivery_offers
    WHERE order_id = ANY(${orderIds})
      AND status = 'ACCEPTED'
    GROUP BY order_id
    HAVING COUNT(*) > 1
  `;

  const overCapacityRiders = await prisma.$queryRaw`
    SELECT id, active_deliveries, max_capacity
    FROM riders
    WHERE id = ANY(${riderIds})
      AND (active_deliveries > max_capacity OR active_deliveries < 0)
  `;

  const assignedOrders = await prisma.order.count({
    where: { id: { in: orderIds }, riderId: { not: null } },
  });

  console.log(`  [5/5] Invariant checks:`);
  console.log(`        - Assigned orders: ${assignedOrders}/${NUM_ORDERS}`);
  console.log(`        - Duplicate assignments: ${duplicateAssignments.length} (expected: 0)`);
  console.log(`        - Over-capacity riders: ${overCapacityRiders.length} (expected: 0)`);
  console.log(`Total elapsed: ${Date.now() - startAll}ms\n`);

  if (duplicateAssignments.length > 0 || overCapacityRiders.length > 0) {
    process.exitCode = 1;
  }

  // Cleanup simulated data to keep the database clean
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.rider.deleteMany({ where: { id: { in: riderIds } } });
  await prisma.restaurant.deleteMany({ where: { id: { in: restaurants.map((r) => r.restaurant.id) } } });
  await prisma.user.deleteMany({
    where: {
      email: {
        contains: batchId,
      },
    },
  });
}

runSimulation()
  .catch((err) => {
    console.error('Simulation failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
