// src/modules/fulfilment/queue.js
// The fulfil queue. api/scheduler only ADD jobs here; the worker process
// (app/worker.js) consumes them. Importing this file never starts a worker.
//
// Retries only cover the steps BEFORE auth (wallet check, pre-auth), which
// move no money. Once an order is FULFILLING the job never throws again.

const { Queue } = require('bullmq');
const redis     = require('../../shared/redis');

const QUEUE_NAME = 'fulfil';

let queue;
function getQueue() {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: redis,
      defaultJobOptions: {
        attempts: 6,
        backoff: { type: 'exponential', delay: 15000 }, // 15s, 30s, 1m, 2m, 4m
        removeOnComplete: { count: 1000 },
        removeOnFail:     { count: 1000 },
      },
    });
  }
  return queue;
}

/** Queue fulfilment for a PAID order. jobId = merchantRef, so duplicates are dropped. */
async function enqueueFulfil(merchantRef) {
  await getQueue().add('fulfil', { merchantRef }, { jobId: merchantRef });
}

module.exports = { QUEUE_NAME, getQueue, enqueueFulfil };
