const { prisma } = require('../../db/prisma');

/**
 * Enqueues a DISPATCH_ORDER job inside the caller's transaction (or standalone Prisma client).
 * Guarantees transactional outbox reliability: an order marked READY always has a durable job.
 */
async function enqueueDispatchOrder(orderId, { tx = prisma, runAt = new Date(), payload = null } = {}) {
  const existing = await tx.dispatchJob.findFirst({
    where: {
      orderId,
      type: 'DISPATCH_ORDER',
      status: { in: ['PENDING', 'PROCESSING'] },
    },
    select: { id: true },
  });

  if (existing) {
    return existing;
  }

  return tx.dispatchJob.create({
    data: {
      orderId,
      type: 'DISPATCH_ORDER',
      status: 'PENDING',
      runAt,
      payload: payload || undefined,
    },
  });
}

/**
 * Enqueues a delayed CHECK_OFFER_EXPIRY job so expired offers automatically advance
 * to the next nearest eligible rider even if the rider never responds.
 */
async function enqueueOfferExpiryCheck(orderId, offerId, expiresAt, { tx = prisma } = {}) {
  return tx.dispatchJob.create({
    data: {
      orderId,
      type: 'CHECK_OFFER_EXPIRY',
      status: 'PENDING',
      runAt: expiresAt,
      payload: { offerId },
    },
  });
}

/**
 * Claims the next due PENDING job atomically using PostgreSQL FOR UPDATE SKIP LOCKED.
 * Multiple worker instances can safely call this concurrently without grabbing the same job.
 */
async function claimNextJob() {
  const rows = await prisma.$queryRaw`
    UPDATE dispatch_jobs
    SET
      status = 'PROCESSING',
      locked_at = NOW(),
      attempts = attempts + 1,
      updated_at = NOW()
    WHERE id = (
      SELECT id
      FROM dispatch_jobs
      WHERE status = 'PENDING'
        AND run_at <= NOW()
      ORDER BY run_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING
      id,
      order_id AS "orderId",
      type,
      status,
      payload,
      attempts,
      max_attempts AS "maxAttempts",
      run_at AS "runAt"
  `;

  return rows.length > 0 ? rows[0] : null;
}

/**
 * Recovers jobs stuck in PROCESSING longer than the lease window (e.g. worker crash).
 */
async function recoverStuckJobs(leaseSeconds = 30) {
  const cutoff = new Date(Date.now() - leaseSeconds * 1000);
  const result = await prisma.dispatchJob.updateMany({
    where: {
      status: 'PROCESSING',
      lockedAt: { lt: cutoff },
    },
    data: {
      status: 'PENDING',
      lockedAt: null,
    },
  });
  return result.count;
}

async function markJobCompleted(jobId) {
  return prisma.dispatchJob.update({
    where: { id: jobId },
    data: {
      status: 'COMPLETED',
      lockedAt: null,
    },
  });
}

/**
 * Marks a failed job for exponential-backoff retry, or terminal FAILED once maxAttempts is reached.
 */
async function markJobFailed(job, errorMessage) {
  const exhausted = job.attempts >= job.maxAttempts;
  const backoffMs = Math.min(30000, 1000 * Math.pow(2, Math.max(0, job.attempts - 1)));
  return prisma.dispatchJob.update({
    where: { id: job.id },
    data: {
      status: exhausted ? 'FAILED' : 'PENDING',
      runAt: exhausted ? job.runAt : new Date(Date.now() + backoffMs),
      lockedAt: null,
      lastError: String(errorMessage || 'Unknown dispatch error').slice(0, 500),
    },
  });
}

module.exports = {
  enqueueDispatchOrder,
  enqueueOfferExpiryCheck,
  claimNextJob,
  recoverStuckJobs,
  markJobCompleted,
  markJobFailed,
};
