// src/services/import.queue.js
// Queue BullMQ des imports massifs. Un job = un lot (import_batches.id).
const { Queue } = require('bullmq');
const { redisConnection } = require('../config/redis');
const logger = require('../utils/logger');

const IMPORT_QUEUE_NAME = 'import-batches';

const importQueue = new Queue(IMPORT_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 30000 },
    removeOnComplete: { age: 3 * 86400, count: 200 },
    removeOnFail: { age: 14 * 86400, count: 200 },
  },
});

/**
 * jobId unique à chaque ajout : le garde-fou contre un double lancement est la
 * transition atomique de statut en base (uploaded -> queued), pas l'id du job.
 * (Un id fixe serait ignoré silencieusement par BullMQ si un ancien job du même
 * id existe encore, ce qui bloquerait un "réessayer".)
 */
async function enqueueImport(batchId) {
  const job = await importQueue.add(
    'process-import',
    { batchId },
    { jobId: `import-${batchId}-${Date.now()}` }
  );
  logger.info(`[IMPORT-QUEUE] Lot ${batchId} enfilé (jobId=${job.id})`);
  return job;
}

module.exports = { importQueue, enqueueImport, IMPORT_QUEUE_NAME };
