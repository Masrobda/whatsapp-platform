// src/workers/push-all-invoices.worker.js
// Usage : node src/workers/push-all-invoices.worker.js [--start-id=0] [--batch=500]
//
// Envoie TOUTE la table mysql_invoices_all de NEXT LTD (PostgreSQL)
// vers SOCADEL (MySQL), par lots, avec pagination par id.

const { query } = require('../config/database');
const axios = require('axios');
const logger = require('../utils/logger');

const SOCADEL_URL = process.env.SOCADEL_INVOICES_URL || 'https://factures.camlight.cm/api/receive_invoices.php';
const API_KEY = process.env.INTERNAL_API_KEY;

// Arguments CLI
const args = process.argv.slice(2);
const getArg = (name, def) => {
  const found = args.find(a => a.startsWith(`--${name}=`));
  return found ? parseInt(found.split('=')[1], 10) : def;
};

const START_ID = getArg('start-id', 0);
const BATCH_SIZE = getArg('batch', 500);

async function pushAllInvoices() {
  logger.info(`[PUSH-ALL] Démarrage envoi complet depuis id > ${START_ID}, batch=${BATCH_SIZE}`);

  // 1. Compter le total pour info
  const countRes = await query(
    `SELECT COUNT(*)::int AS total FROM mysql_invoices_all WHERE id > $1`,
    [START_ID]
  );
  const total = countRes.rows[0].total;
  logger.info(`[PUSH-ALL] ${total} lignes à envoyer`);

  if (total === 0) {
    logger.info('[PUSH-ALL] Rien à envoyer');
    return { success: true, sent: 0 };
  }

  let lastId = START_ID;
  let sentTotal = 0;
  let insertedTotal = 0;
  let updatedTotal = 0;
  let failedTotal = 0;
  let batchNumber = 0;

  while (true) {
    batchNumber++;

    // 2. Récupérer le lot suivant par id
    const res = await query(`
      SELECT
        i.id,
        i.region, i.division, i.mrc, i.agence, i.categorie, i.nom_client,
        i.contact_ws_status, i.numero_contrat, i.numero_facture,
        i.montant, i.unpaid_bills_amount, i.due_date, i.lien_pdf,
        i.date_creation, i.cycle, i.annee, i.telephone,
        i.whatsapp_status, i.whatsapp_sent_at, i.whatsapp_message_id,
        i.whatsapp_attempts, i.whatsapp_error,
        p.montant_paye, p.date_paiement, p.status AS payment_status
      FROM mysql_invoices_all i
      LEFT JOIN oracle_payments p ON p.num_rec = i.numero_facture
      WHERE i.id > $1
      ORDER BY i.id ASC
      LIMIT $2
    `, [lastId, BATCH_SIZE]);

    if (res.rows.length === 0) break;

    const batch = res.rows;
    const batchLastId = batch[batch.length - 1].id;

    // 3. Nettoyer : retirer le champ `id` (car MySQL a son propre AUTO_INCREMENT)
    const invoicesForApi = batch.map(row => {
      const { id, ...rest } = row;
      return rest;
    });

    // 4. Envoyer le lot
    try {
      const response = await axios.post(
        SOCADEL_URL,
        { invoices: invoicesForApi },
        {
          headers: {
            'X-API-Key': API_KEY,
            'Content-Type': 'application/json',
          },
          timeout: 120000, // 2 min pour gros lots
        }
      );

      const data = response.data || {};
      insertedTotal += data.inserted || 0;
      updatedTotal  += data.updated  || 0;
      failedTotal   += data.failed   || 0;
      sentTotal     += batch.length;

      logger.info(
        `[PUSH-ALL] Lot #${batchNumber} (ids ${batch[0].id}→${batchLastId}) : ` +
        `${data.inserted || 0} insérées, ${data.updated || 0} MàJ, ${data.failed || 0} éch. ` +
        `[Progression : ${sentTotal}/${total}]`
      );
    } catch (err) {
      logger.error(`[PUSH-ALL] ❌ Lot #${batchNumber} (ids ${batch[0].id}→${batchLastId}) échoué : ${err.message}`);
      if (err.response) {
        logger.error(`[PUSH-ALL] HTTP ${err.response.status} : ${JSON.stringify(err.response.data).substring(0, 500)}`);
      }
      failedTotal += batch.length;
    }

    lastId = batchLastId;

    if (batch.length < BATCH_SIZE) break; // dernier lot
  }

  logger.info(
    `[PUSH-ALL] ✅ Terminé : ${sentTotal} lignes traitées — ` +
    `${insertedTotal} insérées, ${updatedTotal} MàJ, ${failedTotal} échecs`
  );

  return {
    success: true,
    sent: sentTotal,
    inserted: insertedTotal,
    updated: updatedTotal,
    failed: failedTotal,
    lastId,
  };
}

if (require.main === module) {
  pushAllInvoices()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('[PUSH-ALL] 💥 Erreur fatale:', err.message);
      process.exit(1);
    });
}

module.exports = { pushAllInvoices };
