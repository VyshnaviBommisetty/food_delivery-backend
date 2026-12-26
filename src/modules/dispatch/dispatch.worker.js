const { env } = require('../../config/env');
const { logger } = require('../../utils/logger');
const {
  claimNextJob,
  recoverStuckJobs,
  markJobCompleted,
  markJobFailed,
} = require('./dispatch.queue');
const { dispatchOrder, expireOfferIfNeeded } = require('./dispatch.service');

let timer = null;
let running = false;
let processing = false;
let recoveryTick = 0;

async function processSingleJob(job) {
  if (job.type === 'DISPATCH_ORDER') {
    await dispatchOrder(job.orderId);
  } else if (job.type === 'CHECK_OFFER_EXPIRY') {
    const offerId = job.payload?.offerId;
    if (offerId) {
      await expireOfferIfNeeded(job.orderId, offerId);
    }
  } else {
    throw new Error(`Unknown dispatch job type: ${job.type}`);
  }
}

/**
 * Drains all currently due jobs sequentially (safe to invoke directly in tests or worker loop).
 */
async function drainDueJobs(maxBatch = 25) {
  let processed = 0;
  for (let i = 0; i < maxBatch; i += 1) {
    const job = await claimNextJob();
    if (!job) break;

    try {
      await processSingleJob(job);
      await markJobCompleted(job.id);
    } catch (err) {
      logger.error('Dispatch job failed', {
        jobId: job.id,
        orderId: job.orderId,
        type: job.type,
        attempt: job.attempts,
        error: err.message,
      });
      await markJobFailed(job, err.message);
    }
    processed += 1;
  }
  return processed;
}

async function tick() {
  if (!running || processing) return;
  processing = true;
  try {
    recoveryTick += 1;
    // Periodically recover orphaned PROCESSING jobs (e.g. from sudden crashes)
    if (recoveryTick % 30 === 0) {
      const recovered = await recoverStuckJobs(30);
      if (recovered > 0) {
        logger.warn('Recovered stuck dispatch jobs', { count: recovered });
      }
    }
    await drainDueJobs(25);
  } catch (err) {
    logger.error('Dispatch worker tick error', { error: err.message });
  } finally {
    processing = false;
  }
}

function startDispatchWorker() {
  if (running) return;
  running = true;
  timer = setInterval(tick, env.DISPATCH_POLL_INTERVAL_MS);
  timer.unref();
  logger.info('Dispatch worker started', { pollIntervalMs: env.DISPATCH_POLL_INTERVAL_MS });
}

async function stopDispatchWorker() {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  // Wait briefly if a tick is finishing
  while (processing) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  logger.info('Dispatch worker stopped');
}

module.exports = {
  startDispatchWorker,
  stopDispatchWorker,
  drainDueJobs,
  processSingleJob,
};
