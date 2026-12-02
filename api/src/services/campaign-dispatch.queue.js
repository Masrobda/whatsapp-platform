// src/services/campaign-dispatch.queue.js  (VERSION CORRIGÉE — remplace la précédente)
// ============================================================
// Queue BullMQ dédiée au DISPATCH de campagne.
//
// Correction : jobId = dispatch-<campaignId> est fixe. Si un ancien job de même id
// existe encore (terminé après une pause, ou échoué), BullMQ ignore silencieusement
// le nouvel ajout : la campagne passait 'running' sans qu'aucun worker ne la traite.
// Désormais :
//   - job déjà en attente / actif  -> on le réutilise (jamais deux dispatchs en parallèle)
//   - job terminé / échoué         -> on le supprime, puis on en recrée un
// ============================================================
const { Queue } = require('bullmq');
const { redisConnection } = require('../config/redis');
const logger = require('../utils/logger');

const QUEUE_NAME = 'campaign-dispatch';
const LIVE_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'];

const dispatchQueue = new Queue(QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 10,
    backoff: { type: 'exponential', delay: 10000 },
    removeOnComplete: { age: 86400, count: 500 },
    removeOnFail: { age: 604800, count: 1000 },
  },
});

const jobIdFor = (campaignId) => `dispatch-${campaignId}`;

async function enqueueCampaignDispatch(campaignId) {
  const jobId = jobIdFor(campaignId);

  const existing = await dispatchQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (LIVE_STATES.includes(state)) {
      logger.info(`[DISPATCH-QUEUE] Job déjà ${state} pour campagne ${campaignId}, réutilisé`);
      return existing;
    }
    await existing.remove().catch((e) => logger.warn(`[DISPATCH-QUEUE] Suppression ancien job ${jobId}: ${e.message}`));
  }

  const job = await dispatchQueue.add('dispatch-campaign', { campaignId }, { jobId });
  logger.info(`[DISPATCH-QUEUE] Job de dispatch enfilé pour campagne ${campaignId} (jobId=${job.id})`);
  return job;
}

async function getDispatchJobStatus(campaignId) {
  const job = await dispatchQueue.getJob(jobIdFor(campaignId));
  if (!job) return { exists: false };
  const state = await job.getState();
  return {
    exists: true,
    state,
    progress: job.progress,
    attemptsMade: job.attemptsMade,
    failedReason: job.failedReason || null,
  };
}

async function removeDispatchJob(campaignId) {
  const job = await dispatchQueue.getJob(jobIdFor(campaignId));
  if (!job) return false;
  const state = await job.getState();
  if (state === 'waiting' || state === 'delayed') {
    await job.remove();
    logger.info(`[DISPATCH-QUEUE] Job de dispatch supprimé (était ${state}) pour campagne ${campaignId}`);
    return true;
  }
  logger.info(`[DISPATCH-QUEUE] Job ${state} pour ${campaignId}, arrêt différé au prochain checkpoint`);
  return false;
}

module.exports = {
  dispatchQueue,
  enqueueCampaignDispatch,
  getDispatchJobStatus,
  removeDispatchJob,
  QUEUE_NAME,
};
