// src/workers/import.worker.js
// ============================================================
// WORKER D'IMPORT MASSIF — process PM2 indépendant (mode fork).
//
// Un job = un lot. Trois phases, reprenables après un crash :
//   1. INGESTION   fichier CSV (disque) -> parse -> COPY -> import_contacts_staging
//                  (une seule transaction : soit tout est en staging, soit rien)
//   2. TRANSFERT   staging -> campaign_contacts par lots de 10 000, en UNE requête
//                  atomique (DELETE ... RETURNING + INSERT ... SELECT) : une ligne est
//                  soit en staging, soit dans la campagne, jamais perdue ni dupliquée.
//   3. FINALISATION compteurs, coût estimé, lancement éventuel via launchCampaign()
//                  (donc via campaign-dispatch-worker, comme toutes les campagnes).
// ============================================================
const fs = require('fs');
const fsp = require('fs/promises');
const { Worker } = require('bullmq');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');
const { from: copyFrom } = require('pg-copy-streams');

const { redisConnection } = require('../config/redis');
const { query, getClient } = require('../config/database');
const logger = require('../utils/logger');
const { IMPORT_QUEUE_NAME } = require('../services/import.queue');
const { SINGLE_KEY } = require('../services/import.service');
const { createCampaign, launchCampaign, normalizePhoneForCampaign } = require('../services/campaign.service');

const MOVE_CHUNK = parseInt(process.env.IMPORT_MOVE_CHUNK || '10000', 10);
const REJECT_SAMPLE_MAX = 50;

const clean = (v) => (v === undefined || v === null ? '' : String(v).replace(/\u0000/g, '').trim());

// ------------------------------------------------------------
// Helpers base de données
// ------------------------------------------------------------
async function loadBatch(batchId) {
  const res = await query(`SELECT * FROM import_batches WHERE id = $1`, [batchId]);
  return res.rows[0] || null;
}

/** Met à jour un lot, sans jamais écraser un statut 'cancelled'. */
async function patchBatch(batchId, fields) {
  const keys = Object.keys(fields);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  await query(
    `UPDATE import_batches SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1 AND status <> 'cancelled'`,
    [batchId, ...keys.map((k) => fields[k])]
  );
}

async function isCancelled(batchId) {
  const res = await query(`SELECT status FROM import_batches WHERE id = $1`, [batchId]);
  return !res.rows[0] || res.rows[0].status === 'cancelled';
}

async function cleanupCancelled(batch) {
  await query(`DELETE FROM import_contacts_staging WHERE import_batch_id = $1`, [batch.id]);
  if (batch.file_path) await fsp.unlink(batch.file_path).catch(() => {});
  logger.info(`[IMPORT] Lot ${batch.id} annulé, staging et fichier nettoyés`);
  return { cancelled: true };
}

// ------------------------------------------------------------
// PHASE 1 — Ingestion : CSV -> COPY -> staging
// ------------------------------------------------------------
async function ingestFile(batch) {
  const cfg = batch.config;
  if (!batch.file_path || !fs.existsSync(batch.file_path)) {
    throw new Error('Fichier source introuvable sur le serveur');
  }

  const stats = { valid: 0, invalid: 0, rejects: [] };
  const reject = (line, reason, value) => {
    stats.invalid++;
    if (stats.rejects.length < REJECT_SAMPLE_MAX) {
      stats.rejects.push({ line, reason, value: String(value === undefined || value === null ? '' : value).slice(0, 60) });
    }
  };

  const parser = parse({
    columns: (header) => header.map((h) => String(h).trim()),
    bom: true,
    delimiter: batch.delimiter,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_records_with_error: true,
    on_skip: (err) => reject(null, 'Ligne illisible (CSV mal formé)', err && err.message),
    info: true,
  });

  const toRow = new Transform({
    objectMode: true,
    transform({ record, info }, _enc, cb) {
      const line = info.lines;

      const phone = normalizePhoneForCampaign(record[cfg.phone_column]);
      if (!phone) { reject(line, 'Numéro invalide', record[cfg.phone_column]); return cb(); }

      let key = SINGLE_KEY;
      if (cfg.template_mode === 'column') {
        key = clean(record[cfg.template_column]);
        if (!key) { reject(line, 'Template manquant', ''); return cb(); }
      }

      // Valeurs dans l'ordre choisi par le client. Les vides en fin de ligne sont ignorés :
      // un fichier peut ainsi mélanger des templates à 2 et à 5 variables.
      const ordered = cfg.variable_columns.map((c) => clean(record[c]));
      while (ordered.length && ordered[ordered.length - 1] === '') ordered.pop();

      const variables = {};
      for (const c of cfg.variable_columns) variables[c] = clean(record[c]);

      const name = cfg.name_column ? clean(record[cfg.name_column]) : '';

      stats.valid++;
      if (stats.valid % 50000 === 0) {
        // compteur live pour l'écran de suivi (connexion distincte de celle du COPY)
        query(`UPDATE import_batches SET total_rows = $2, valid_rows = $3, updated_at = NOW() WHERE id = $1`,
          [batch.id, stats.valid + stats.invalid, stats.valid]).catch(() => {});
      }
      cb(null, [batch.id, batch.client_id, key, phone, name, JSON.stringify(variables), JSON.stringify(ordered), line]);
    },
  });

  const copySql =
    `COPY import_contacts_staging (import_batch_id, client_id, template_key, phone_number, name, variables, variables_order, line_number)
     FROM STDIN WITH (FORMAT csv)`;

  const client = await getClient();
  let released = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 0');
    // Idempotence : un nouvel essai repart d'un staging propre pour ce lot
    await client.query(`DELETE FROM import_contacts_staging WHERE import_batch_id = $1`, [batch.id]);

    const copyStream = client.query(copyFrom(copySql));
    await pipeline(fs.createReadStream(batch.file_path), parser, toRow, stringify(), copyStream);

    await client.query(
      `UPDATE import_batches
       SET ingested_at = NOW(), total_rows = $2, valid_rows = $3, invalid_rows = $4, rejects_sample = $5, updated_at = NOW()
       WHERE id = $1`,
      [batch.id, stats.valid + stats.invalid, stats.valid, stats.invalid, JSON.stringify(stats.rejects)]
    );
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connexion à jeter */ }
    client.release(true); // détruit la connexion : l'état COPY peut être incohérent
    released = true;
    throw err;
  } finally {
    if (!released) client.release();
  }

  logger.info(`[IMPORT] Lot ${batch.id}: ${stats.valid} lignes valides, ${stats.invalid} rejetées`);
}

// ------------------------------------------------------------
// PHASE 2a — Une campagne par template
// ------------------------------------------------------------
async function rejectTemplateGroup(batchId, key, templateName) {
  const sample = JSON.stringify([{ line: null, reason: 'Template inconnu ou non approuvé', value: templateName.slice(0, 60) }]);
  await query(
    `WITH del AS (
       DELETE FROM import_contacts_staging WHERE import_batch_id = $1 AND template_key = $2 RETURNING 1
     )
     UPDATE import_batches
     SET invalid_rows = invalid_rows + (SELECT COUNT(*) FROM del),
         valid_rows   = valid_rows   - (SELECT COUNT(*) FROM del),
         rejects_sample = rejects_sample || $3::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [batchId, key, sample]
  );
}

async function ensureCampaigns(batch) {
  const cfg = batch.config;
  const groups = await query(
    `SELECT template_key FROM import_contacts_staging WHERE import_batch_id = $1 GROUP BY template_key`,
    [batch.id]
  );
  const existing = await query(`SELECT template_key FROM import_batch_campaigns WHERE batch_id = $1`, [batch.id]);
  const have = new Set(existing.rows.map((r) => r.template_key));

  const templateOf = (key) => (key === SINGLE_KEY ? cfg.template_name : key);
  const keys = groups.rows.map((r) => r.template_key);
  if (keys.length === 0) return;

  const approved = await query(
    `SELECT name FROM templates WHERE name = ANY($1::text[]) AND status = 'approved'`,
    [keys.map(templateOf)]
  );
  const okSet = new Set(approved.rows.map((r) => r.name));

  for (const key of keys) {
    if (have.has(key)) continue;
    const tpl = templateOf(key);

    if (!okSet.has(tpl)) {
      await rejectTemplateGroup(batch.id, key, tpl);
      continue;
    }

    const created = await createCampaign(batch.client_id, batch.created_by, {
      name: cfg.template_mode === 'column' ? `${cfg.campaign_name} — ${tpl}` : cfg.campaign_name,
      campaign_type: 'broadcast',
      phone_number: cfg.sender_phone,
      template_name: tpl,
      template_language: cfg.template_language || 'fr',
      scheduled_at: cfg.launch_mode === 'scheduled' ? cfg.scheduled_at : null,
      // Pas de pause artificielle entre les lots : le débit est régulé par la
      // file d'envoi (limiter du whatsapp-worker), pas par un sleep.
      batch_interval_seconds: 0,
      contacts: [],
    });

    await query(
      `INSERT INTO import_batch_campaigns (batch_id, template_key, campaign_id) VALUES ($1, $2, $3)
       ON CONFLICT (batch_id, template_key) DO NOTHING`,
      [batch.id, key, created.campaign.id]
    );
    logger.info(`[IMPORT] Lot ${batch.id}: campagne ${created.campaign.id} créée (template ${tpl})`);
  }
}

// ------------------------------------------------------------
// PHASE 2b — Transfert staging -> campaign_contacts (atomique, par lots)
//
// ⚠️ FIX : la requête est lourde (NOT EXISTS blacklist × 10 000 lignes).
// On la wrappe dans une transaction avec SET LOCAL statement_timeout = 0,
// sinon un timeout PG annule la requête en plein transfert.
// ------------------------------------------------------------
async function moveChunk(batch) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 0');

    const res = await client.query(
      `WITH picked AS (
         SELECT id FROM import_contacts_staging
         WHERE import_batch_id = $1
         ORDER BY id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ),
       moved AS (
         DELETE FROM import_contacts_staging s
         USING picked p
         WHERE s.id = p.id
         RETURNING s.template_key, s.phone_number, s.name, s.variables, s.variables_order
       ),
       ins AS (
         INSERT INTO campaign_contacts (id, campaign_id, phone_number, name, email, variables, variables_order, status)
         SELECT gen_random_uuid(), ibc.campaign_id, m.phone_number, m.name, NULL, m.variables, m.variables_order, 'pending'
         FROM moved m
         JOIN import_batch_campaigns ibc ON ibc.batch_id = $1 AND ibc.template_key = m.template_key
         WHERE NOT EXISTS (
           SELECT 1 FROM campaign_blacklist b WHERE b.client_id = $3 AND b.phone_number = m.phone_number
         )
         ON CONFLICT (campaign_id, phone_number) DO NOTHING
         RETURNING 1
       ),
       upd AS (
         UPDATE import_batches
         SET moved_rows = moved_rows + (SELECT COUNT(*) FROM moved), updated_at = NOW()
         WHERE id = $1
         RETURNING 1
       )
       SELECT (SELECT COUNT(*) FROM moved)::int AS moved, (SELECT COUNT(*) FROM ins)::int AS inserted`,
      [batch.id, MOVE_CHUNK, batch.client_id]
    );

    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function moveAll(batch, job) {
  while (true) {
    if (await isCancelled(batch.id)) return false;
    const { moved, inserted } = await moveChunk(batch);
    if (moved === 0) return true;
    logger.debug(`[IMPORT] Lot ${batch.id}: chunk ${moved} lignes, ${inserted} insérées`);
    await job.updateProgress({ moved, inserted }).catch(() => {});
  }
}

// ------------------------------------------------------------
// PHASE 3 — Finalisation
//
// ⚠️ FIX + OPTIMISATION : au lieu de N requêtes SELECT/UPDATE par campagne
// (N = nombre de templates distincts), on fait 3 requêtes groupées :
//   - 1 SELECT COUNT(*) GROUP BY campaign_id
//   - 1 UPDATE campaigns FROM unnest(ids[], counts[])
//   - 1 UPDATE import_batch_campaigns FROM unnest(template_keys[], counts[])
// Sur un fichier à 50 templates, on passe de 100 requêtes à 3.
// ------------------------------------------------------------
async function finalize(batch) {
  const cfg = batch.config;
  const warnings = [];

  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 0');

    const rateRes = await client.query(`SELECT message_cost FROM clients WHERE id = $1`, [batch.client_id]);
    const unitCost = parseFloat(rateRes.rows[0] && rateRes.rows[0].message_cost) || 20;

    const maps = await client.query(
      `SELECT template_key, campaign_id FROM import_batch_campaigns WHERE batch_id = $1 ORDER BY template_key`,
      [batch.id]
    );

    if (maps.rows.length === 0) {
      await client.query('COMMIT');
      await patchBatch(batch.id, {
        status: 'completed', phase: 'done', inserted_rows: 0,
        warnings: JSON.stringify([]), finished_at: new Date(),
      });
      if (batch.file_path) await fsp.unlink(batch.file_path).catch(() => {});
      logger.info(`[IMPORT] Lot ${batch.id} terminé: 0 contacts, 0 campagne`);
      return { completed: true, inserted: 0, campaigns: 0 };
    }

    const campaignIds = maps.rows.map((r) => r.campaign_id);
    const templateKeys = maps.rows.map((r) => r.template_key);

    // 1 seule requête pour tous les counts
    const counts = await client.query(
      `SELECT campaign_id, COUNT(*)::bigint AS n
       FROM campaign_contacts
       WHERE campaign_id = ANY($1::uuid[])
       GROUP BY campaign_id`,
      [campaignIds]
    );
    const countMap = new Map(counts.rows.map((r) => [r.campaign_id, Number(r.n)]));
    const insertedArr = campaignIds.map((id) => countMap.get(id) || 0);
    const inserted = insertedArr.reduce((a, b) => a + b, 0);

    // 1 seule requête pour tous les UPDATE campaigns
    await client.query(
      `UPDATE campaigns c
       SET total_contacts = x.n,
           estimated_cost = x.n * $1,
           updated_at = NOW()
       FROM unnest($2::uuid[], $3::bigint[]) AS x(id, n)
       WHERE c.id = x.id`,
      [unitCost, campaignIds, insertedArr]
    );

    // 1 seule requête pour tous les UPDATE import_batch_campaigns
    await client.query(
      `UPDATE import_batch_campaigns ibc
       SET row_count = x.n
       FROM unnest($2::text[], $3::bigint[]) AS x(template_key, n)
       WHERE ibc.batch_id = $1 AND ibc.template_key = x.template_key`,
      [batch.id, templateKeys, insertedArr]
    );

    await client.query('COMMIT');

    // Lancement hors transaction (chaque launchCampaign a sa propre transaction
    // et enfile un job BullMQ, incompatible avec une transaction ouverte ici).
    const toLaunch = campaignIds.filter((_, i) => insertedArr[i] > 0);
    if (cfg.launch_mode !== 'draft') {
      for (const campaignId of toLaunch) {
        try {
          await launchCampaign(campaignId, batch.client_id, batch.created_by);
        } catch (e) {
          warnings.push(`Campagne ${campaignId} non lancée : ${e.message || e}`);
          logger.error(`[IMPORT] Lancement campagne ${campaignId} échoué:`, e);
        }
      }
    }

    await patchBatch(batch.id, {
      status: 'completed',
      phase: 'done',
      inserted_rows: inserted,
      warnings: JSON.stringify(warnings),
      finished_at: new Date(),
    });
    if (batch.file_path) await fsp.unlink(batch.file_path).catch(() => {});

    logger.info(`[IMPORT] Lot ${batch.id} terminé: ${inserted} contacts dans ${maps.rows.length} campagne(s)`);
    return { completed: true, inserted, campaigns: maps.rows.length };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

// ------------------------------------------------------------
// Job BullMQ
// ------------------------------------------------------------
async function processImportJob(job) {
  const { batchId } = job.data;
  let batch = await loadBatch(batchId);
  if (!batch) return { skipped: 'NOT_FOUND' };
  if (batch.status === 'cancelled') return cleanupCancelled(batch);
  if (batch.status === 'completed') return { skipped: 'ALREADY_COMPLETED' };

  logger.info(`[IMPORT] ▶ Lot ${batchId} (attempt ${job.attemptsMade + 1})`);
  await patchBatch(batchId, { status: 'ingesting', phase: 'ingesting', started_at: batch.started_at || new Date(), error_message: null });

  if (!batch.ingested_at) {
    await ingestFile(batch);
    if (await isCancelled(batchId)) return cleanupCancelled(batch);
  }

  await patchBatch(batchId, { status: 'processing', phase: 'processing' });
  batch = await loadBatch(batchId);

  await ensureCampaigns(batch);
  const finished = await moveAll(batch, job);
  if (!finished) return cleanupCancelled(batch);

  batch = await loadBatch(batchId);
  return finalize(batch);
}

// ------------------------------------------------------------
// Maintenance : staging orphelin, fichiers jamais démarrés
//
// ⚠️ FIX : le DELETE ... WHERE NOT EXISTS peut parcourir des millions de
// lignes. Wrappé dans une transaction avec SET LOCAL statement_timeout = 0.
// ------------------------------------------------------------
async function maintenance() {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 0');

    // Staging dont le lot n'existe plus ou est annulé/terminé
    // (on garde 'failed' : un "réessayer" en a besoin)
    await client.query(
      `DELETE FROM import_contacts_staging s
       WHERE NOT EXISTS (
         SELECT 1 FROM import_batches b
         WHERE b.id = s.import_batch_id AND b.status IN ('queued','ingesting','processing','failed')
       )`
    );

    const stale = await client.query(
      `DELETE FROM import_batches WHERE status = 'uploaded' AND created_at < NOW() - INTERVAL '24 hours' RETURNING file_path`
    );

    await client.query('COMMIT');

    for (const r of stale.rows) if (r.file_path) await fsp.unlink(r.file_path).catch(() => {});
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    logger.error('[IMPORT] Erreur maintenance:', err.message);
  } finally {
    client.release();
  }
}

// ------------------------------------------------------------
// Démarrage
// ------------------------------------------------------------
const worker = new Worker(IMPORT_QUEUE_NAME, processImportJob, {
  connection: redisConnection,
  concurrency: parseInt(process.env.IMPORT_WORKER_CONCURRENCY || '1', 10),
  lockDuration: 120000,
  stalledInterval: 60000,
  maxStalledCount: 10,
});

worker.on('completed', (job, result) => logger.info(`[IMPORT] ✅ Job ${job.id}: ${JSON.stringify(result)}`));

worker.on('failed', async (job, err) => {
  logger.error(`[IMPORT] ❌ Job ${job && job.id} (attempt ${job && job.attemptsMade}): ${err.message}`);
  if (job && job.attemptsMade >= (job.opts.attempts || 1)) {
    await patchBatch(job.data.batchId, {
      status: 'failed',
      phase: 'failed',
      error_message: String(err.message).slice(0, 500),
      finished_at: new Date(),
    }).catch(() => {});
  }
});

worker.on('error', (err) => logger.error(`[IMPORT] 🔥 Erreur worker: ${err.message}`));

maintenance();
const maintenanceTimer = setInterval(maintenance, 60 * 60 * 1000);
logger.info('[IMPORT] Worker d\'import démarré');

async function shutdown(signal) {
  logger.info(`[IMPORT] 🛑 [${signal}] Arrêt gracieux...`);
  clearInterval(maintenanceTimer);
  await worker.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = { processImportJob, worker };
