// src/services/webhook-reconciler.service.js
// Rejoue automatiquement les webhooks "orphelins" : événements Wati arrivés
// avant que le worker n'ait enregistré wati_local_id (course SENT vs markMessageAsSent),
// ou pendant un incident.
//
// Fonctionnement : toutes les 60 s, prend les orphelins non traités (> 1 min, < 3 jours),
// retient l'événement le plus avancé (read > delivered > sent, ou failed) et le rejoue
// via controller.updateMessageStatus. Si le message est trouvé, l'orphelin est marqué
// processed = true par le contrôleur.
//
// Verrou Redis : un seul process (pm2) exécute le cycle à la fois.

const { query } = require('../config/database');
const { redisConnection } = require('../config/redis');
const logger = require('../utils/logger');

const INTERVAL_MS = 60 * 1000;
const BATCH_SIZE  = 500;
const LOCK_KEY    = 'lock:webhook-orphan-reconciler';

function pickBestEvent(o) {
  if (o.read_at)      return { eventType: 'sentMessageREAD_v2',      status: 'read',      at: o.read_at };
  if (o.delivered_at) return { eventType: 'sentMessageDELIVERED_v2', status: 'delivered', at: o.delivered_at };
  if (o.sent_at)      return { eventType: 'sentMessageSENT_v2',      status: 'sent',      at: o.sent_at };
  if (o.failed_at)    return { eventType: 'templateMessageFailed_v2', status: 'failed',   at: o.failed_at };
  return null;
}

async function runOnce(controller) {
  const lock = await redisConnection.set(LOCK_KEY, '1', 'EX', 55, 'NX');
  if (!lock) return; // un autre process s'en occupe

  const { rows } = await query(
    `SELECT local_message_id, whatsapp_message_id,
            sent_at, delivered_at, read_at, failed_at
       FROM orphan_webhooks
      WHERE COALESCE(processed, false) = false
        AND created_at < NOW() - INTERVAL '1 minute'
        AND created_at > NOW() - INTERVAL '3 days'
      ORDER BY created_at ASC
      LIMIT $1`,
    [BATCH_SIZE]
  );

  if (rows.length === 0) return;

  let replayed = 0;
  for (const o of rows) {
    const best = pickBestEvent(o);
    if (!best) continue;
    try {
      await controller.updateMessageStatus(
        o.whatsapp_message_id || null,
        best.status,
        String(Math.floor(new Date(best.at).getTime() / 1000)),
        best.eventType,
        o.local_message_id || null,
        best.status === 'failed' ? 'Échec d\'envoi WATI/Meta (rejoué)' : null
      );
      replayed++;
    } catch (err) {
      logger.warn(`[RECONCILER] ${o.local_message_id}: ${err.message}`);
    }
  }

  logger.info(`[RECONCILER] ${replayed}/${rows.length} orphelins rejoués`);
}

function start(controller) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOnce(controller);
    } catch (err) {
      logger.error('[RECONCILER] cycle:', err.message);
    } finally {
      running = false;
    }
  };
  setInterval(tick, INTERVAL_MS);
  logger.info('[RECONCILER] démarré (cycle 60 s)');
}

module.exports = { start, runOnce };
