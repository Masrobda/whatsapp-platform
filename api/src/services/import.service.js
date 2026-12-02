// src/services/import.service.js
// ============================================================
// Côté API du module d'import massif.
// L'API ne fait AUCUN traitement lourd : elle écrit le fichier sur disque en
// streaming, lit l'en-tête pour l'aperçu, valide la configuration puis enfile
// un job. Tout le reste (COPY, transfert, campagnes) est dans import.worker.js.
// ============================================================
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const { v4: uuidv4 } = require('uuid');
const { parse: parseSync } = require('csv-parse/sync');
const { query } = require('../config/database');
const logger = require('../utils/logger');
const { enqueueImport } = require('./import.queue');
const { launchCampaign } = require('./campaign.service');

const IMPORT_DIR = process.env.IMPORT_DIR || path.resolve(__dirname, '../../storage/imports');
const MAX_FILE_BYTES = parseInt(process.env.IMPORT_MAX_BYTES || String(2 * 1024 * 1024 * 1024), 10); // 2 Go
const SINGLE_KEY = '__single__';
const LAUNCH_MODES = ['draft', 'now', 'scheduled'];
const ACTIVE_STATUSES = ['queued', 'ingesting', 'processing'];

const httpError = (statusCode, code, message) => ({ statusCode, code, message });

// ------------------------------------------------------------
// Détection du format
// ------------------------------------------------------------
function detectDelimiter(headerLine) {
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestCount = -1;
  for (const d of candidates) {
    const count = headerLine.split(d).length - 1;
    if (count > bestCount) { best = d; bestCount = count; }
  }
  return best;
}

const normHeader = (s) =>
  String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

function guessColumns(columns) {
  const find = (names) => columns.find((c) => names.includes(normHeader(c))) || null;
  return {
    phone_column: find(['phonenumber', 'phone', 'telephone', 'tel', 'numero', 'mobile', 'whatsapp', 'gsm']),
    name_column: find(['name', 'nom', 'prenom', 'nomcomplet', 'client', 'fullname']),
    template_column: find(['template', 'templatename', 'modele']),
  };
}

function countLines(filePath) {
  return new Promise((resolve, reject) => {
    let n = 0;
    fs.createReadStream(filePath)
      .on('data', (chunk) => { for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) n++; })
      .on('end', () => resolve(n))
      .on('error', reject);
  });
}

/**
 * Lit les premiers Ko du fichier : séparateur, en-têtes, 5 premières lignes.
 */
async function inspectFile(filePath) {
  const fh = await fsp.open(filePath, 'r');
  let text;
  try {
    const buf = Buffer.alloc(256 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    text = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) throw httpError(400, 'EMPTY_FILE', 'Le fichier est vide');

  const delimiter = detectDelimiter(text.split(/\r?\n/, 1)[0]);
  const opts = { delimiter, to: 6, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, trim: true };

  let records;
  try {
    records = parseSync(text, opts);
  } catch (e) {
    // Le bloc lu peut s'arrêter au milieu d'une ligne : on retente sans la dernière ligne partielle.
    try {
      records = parseSync(text.slice(0, Math.max(0, text.lastIndexOf('\n'))), opts);
    } catch (e2) {
      throw httpError(400, 'INVALID_CSV', 'Fichier illisible : vérifiez que c\'est bien un CSV (UTF-8)');
    }
  }
  if (!records.length) throw httpError(400, 'EMPTY_FILE', 'Aucune ligne détectée dans le fichier');

  const columns = records[0].map((c) => String(c).trim());
  const emptyIdx = columns.findIndex((c) => !c);
  if (emptyIdx !== -1) throw httpError(400, 'EMPTY_HEADER', `La colonne ${emptyIdx + 1} n'a pas de nom dans la première ligne`);
  if (new Set(columns).size !== columns.length) {
    throw httpError(400, 'DUPLICATE_HEADER', 'Deux colonnes portent le même nom : renommez-les dans la première ligne');
  }

  const preview = records.slice(1, 6).map((r) =>
    Object.fromEntries(columns.map((c, i) => [c, r[i] === undefined ? '' : String(r[i])]))
  );

  return { delimiter, columns, preview };
}

// ------------------------------------------------------------
// Upload
// ------------------------------------------------------------
async function createBatchFromUpload(clientId, userId, fileStream, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (!['.csv', '.txt', '.tsv'].includes(ext)) {
    throw httpError(400, 'UNSUPPORTED_FORMAT',
      'Format non supporté. Exportez votre fichier Excel en CSV (Fichier > Enregistrer sous > CSV UTF-8).');
  }

  await fsp.mkdir(IMPORT_DIR, { recursive: true });
  const batchId = uuidv4();
  const filePath = path.join(IMPORT_DIR, `${batchId}.csv`);

  try {
    await pipeline(fileStream, fs.createWriteStream(filePath));
    if (fileStream.truncated) throw httpError(413, 'FILE_TOO_LARGE', 'Fichier trop volumineux');

    const stat = await fsp.stat(filePath);
    const [{ delimiter, columns, preview }, lines] = await Promise.all([inspectFile(filePath), countLines(filePath)]);

    await query(
      `INSERT INTO import_batches (id, client_id, created_by, file_name, file_path, file_size, delimiter, columns, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'uploaded')`,
      [batchId, clientId, userId ? String(userId) : null, originalName, filePath, stat.size, delimiter, JSON.stringify(columns)]
    );

    logger.info(`[IMPORT] Fichier reçu: batch=${batchId} client=${clientId} ${stat.size} octets`);
    return {
      batch_id: batchId,
      file_name: originalName,
      file_size: stat.size,
      delimiter,
      columns,
      preview,
      estimated_rows: Math.max(0, lines - 1),
      suggested: guessColumns(columns),
    };
  } catch (err) {
    await fsp.unlink(filePath).catch(() => {});
    if (err && err.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw httpError(413, 'FILE_TOO_LARGE', 'Fichier trop volumineux');
    }
    throw err;
  }
}

// ------------------------------------------------------------
// Templates
// ------------------------------------------------------------
async function getTemplateInfo(name) {
  const clean = String(name || '').trim();
  if (!clean) return { exists: false, variable_count: 0 };
  const res = await query(
    `SELECT body_content FROM templates WHERE name = $1 AND status = 'approved' LIMIT 1`,
    [clean]
  );
  if (res.rows.length === 0) return { exists: false, variable_count: 0 };
  const nums = [...String(res.rows[0].body_content || '').matchAll(/{{(\d+)}}/g)].map((m) => parseInt(m[1], 10));
  return { exists: true, variable_count: nums.length ? Math.max(...nums) : 0 };
}

// ------------------------------------------------------------
// Lecture
// ------------------------------------------------------------
async function getBatchRow(clientId, batchId) {
  const res = await query(`SELECT * FROM import_batches WHERE id = $1 AND client_id = $2`, [batchId, clientId]);
  if (res.rows.length === 0) throw httpError(404, 'NOT_FOUND', 'Import introuvable');
  return res.rows[0];
}

async function getBatch(clientId, batchId) {
  const batch = await getBatchRow(clientId, batchId);
  const camps = await query(
    `SELECT ibc.template_key, ibc.campaign_id, ibc.row_count, c.name, c.status, c.total_contacts
     FROM import_batch_campaigns ibc
     LEFT JOIN campaigns c ON c.id = ibc.campaign_id
     WHERE ibc.batch_id = $1
     ORDER BY c.name`,
    [batchId]
  );
  const { file_path, ...safe } = batch; // le chemin disque n'a pas à sortir de l'API
  return { success: true, batch: safe, campaigns: camps.rows };
}

async function listBatches(clientId, { page = 1, limit = 20 } = {}) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const off = (Math.max(parseInt(page, 10) || 1, 1) - 1) * lim;
  const res = await query(
    `SELECT id, file_name, file_size, status, phase, total_rows, valid_rows, invalid_rows, moved_rows,
            inserted_rows, error_message, config, warnings, created_at, started_at, finished_at
     FROM import_batches
     WHERE client_id = $1
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [clientId, lim, off]
  );
  return { success: true, batches: res.rows };
}

// ------------------------------------------------------------
// Démarrage
// ------------------------------------------------------------
function buildConfig(raw, columns) {
  const has = (c) => typeof c === 'string' && columns.includes(c);
  const cfg = {};

  if (!has(raw.phone_column)) throw httpError(400, 'PHONE_COLUMN_REQUIRED', 'Choisissez la colonne du numéro de téléphone');
  cfg.phone_column = raw.phone_column;
  cfg.name_column = has(raw.name_column) ? raw.name_column : null;

  const vars = Array.isArray(raw.variable_columns) ? raw.variable_columns : [];
  if (vars.some((c) => !has(c))) throw httpError(400, 'INVALID_COLUMN', 'Une colonne de variable est inconnue');
  if (new Set(vars).size !== vars.length) throw httpError(400, 'DUPLICATE_COLUMN', 'Une même colonne est utilisée plusieurs fois dans les variables');
  if (vars.includes(cfg.phone_column)) throw httpError(400, 'INVALID_COLUMN', 'La colonne du téléphone ne peut pas être une variable');
  cfg.variable_columns = vars;

  cfg.template_mode = raw.template_mode === 'column' ? 'column' : 'single';
  if (cfg.template_mode === 'column') {
    if (!has(raw.template_column)) throw httpError(400, 'TEMPLATE_COLUMN_REQUIRED', 'Choisissez la colonne qui contient le nom du template');
    cfg.template_column = raw.template_column;
    cfg.template_name = null;
  } else {
    cfg.template_name = String(raw.template_name || '').trim();
    if (!cfg.template_name) throw httpError(400, 'TEMPLATE_REQUIRED', 'Choisissez un template');
    cfg.template_column = null;
  }
  cfg.template_language = String(raw.template_language || 'fr').trim() || 'fr';

  cfg.sender_phone = String(raw.sender_phone || '').trim();
  if (!cfg.sender_phone) throw httpError(400, 'SENDER_REQUIRED', 'Choisissez le numéro émetteur');

  cfg.campaign_name = String(raw.campaign_name || '').trim().slice(0, 200);
  if (!cfg.campaign_name) throw httpError(400, 'NAME_REQUIRED', 'Donnez un nom à la campagne');

  cfg.launch_mode = LAUNCH_MODES.includes(raw.launch_mode) ? raw.launch_mode : 'draft';
  cfg.scheduled_at = null;
  if (cfg.launch_mode === 'scheduled') {
    const d = new Date(raw.scheduled_at);
    if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() + 60 * 1000) {
      throw httpError(400, 'INVALID_SCHEDULE', 'Choisissez une date d\'envoi dans le futur');
    }
    cfg.scheduled_at = d.toISOString();
  }
  return cfg;
}

async function startImport(clientId, userId, batchId, rawConfig = {}) {
  const batch = await getBatchRow(clientId, batchId);
  if (batch.status !== 'uploaded') throw httpError(409, 'INVALID_STATUS', 'Cet import a déjà été démarré');

  const cfg = buildConfig(rawConfig, batch.columns);

  if (cfg.template_mode === 'single') {
    const info = await getTemplateInfo(cfg.template_name);
    if (!info.exists) throw httpError(400, 'TEMPLATE_NOT_FOUND', `Le template "${cfg.template_name}" n'existe pas ou n'est pas approuvé`);
  }

  // Transition atomique : un double clic ne peut pas enfiler deux jobs.
  const claimed = await query(
    `UPDATE import_batches
     SET config = $3, status = 'queued', phase = 'queued', error_message = NULL, updated_at = NOW()
     WHERE id = $1 AND client_id = $2 AND status = 'uploaded'
     RETURNING id`,
    [batchId, clientId, JSON.stringify(cfg)]
  );
  if (claimed.rowCount === 0) throw httpError(409, 'INVALID_STATUS', 'Cet import a déjà été démarré');

  try {
    await enqueueImport(batchId);
  } catch (err) {
    await query(`UPDATE import_batches SET status = 'uploaded', phase = NULL WHERE id = $1`, [batchId]);
    throw err;
  }
  return { success: true, status: 'queued' };
}

// ------------------------------------------------------------
// Contrôle
// ------------------------------------------------------------
async function cancelBatch(clientId, batchId) {
  const res = await query(
    `UPDATE import_batches SET status = 'cancelled', phase = 'cancelled', finished_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND client_id = $2 AND status = ANY($3::text[])
     RETURNING id`,
    [batchId, clientId, ACTIVE_STATUSES]
  );
  if (res.rowCount === 0) throw httpError(409, 'INVALID_STATUS', 'Seul un import en cours peut être annulé');
  // Le worker détecte l'annulation entre deux étapes, puis nettoie staging et fichier.
  return { success: true };
}

async function retryBatch(clientId, batchId) {
  const res = await query(
    `UPDATE import_batches SET status = 'queued', phase = 'queued', error_message = NULL, finished_at = NULL, updated_at = NOW()
     WHERE id = $1 AND client_id = $2 AND status = 'failed'
     RETURNING file_path, ingested_at`,
    [batchId, clientId]
  );
  if (res.rowCount === 0) throw httpError(409, 'INVALID_STATUS', 'Seul un import en échec peut être relancé');
  const { file_path, ingested_at } = res.rows[0];
  if (!ingested_at && (!file_path || !fs.existsSync(file_path))) {
    await query(`UPDATE import_batches SET status = 'failed', error_message = 'Fichier source introuvable, réimportez-le' WHERE id = $1`, [batchId]);
    throw httpError(410, 'FILE_GONE', 'Le fichier source n\'existe plus : réimportez-le');
  }
  await enqueueImport(batchId);
  return { success: true, status: 'queued' };
}

async function deleteBatch(clientId, batchId) {
  const batch = await getBatchRow(clientId, batchId);
  if (ACTIVE_STATUSES.includes(batch.status)) {
    throw httpError(409, 'INVALID_STATUS', 'Annulez d\'abord l\'import en cours');
  }
  if (batch.file_path) await fsp.unlink(batch.file_path).catch(() => {});
  await query(`DELETE FROM import_contacts_staging WHERE import_batch_id = $1`, [batchId]);
  await query(`DELETE FROM import_batches WHERE id = $1 AND client_id = $2`, [batchId, clientId]);
  return { success: true }; // les campagnes déjà créées ne sont pas touchées
}

/**
 * Lance les campagnes en brouillon d'un lot terminé.
 */
async function launchBatchCampaigns(clientId, userId, batchId, { scheduled_at } = {}) {
  const batch = await getBatchRow(clientId, batchId);
  if (batch.status !== 'completed') throw httpError(409, 'INVALID_STATUS', 'L\'import doit être terminé avant de lancer les campagnes');

  let when = null;
  if (scheduled_at) {
    const d = new Date(scheduled_at);
    if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() + 60 * 1000) {
      throw httpError(400, 'INVALID_SCHEDULE', 'Choisissez une date d\'envoi dans le futur');
    }
    when = d.toISOString();
  }

  const camps = await query(
    `SELECT ibc.campaign_id, c.name, c.status
     FROM import_batch_campaigns ibc JOIN campaigns c ON c.id = ibc.campaign_id
     WHERE ibc.batch_id = $1`,
    [batchId]
  );

  const results = [];
  for (const c of camps.rows) {
    if (c.status !== 'draft') { results.push({ campaign_id: c.campaign_id, name: c.name, skipped: true, status: c.status }); continue; }
    try {
      if (when) await query(`UPDATE campaigns SET scheduled_at = $2 WHERE id = $1`, [c.campaign_id, when]);
      const r = await launchCampaign(c.campaign_id, clientId, userId);
      results.push({ campaign_id: c.campaign_id, name: c.name, status: r.status });
    } catch (e) {
      results.push({ campaign_id: c.campaign_id, name: c.name, error: e.message || String(e) });
    }
  }
  return { success: true, results };
}

module.exports = {
  IMPORT_DIR,
  MAX_FILE_BYTES,
  SINGLE_KEY,
  ACTIVE_STATUSES,
  createBatchFromUpload,
  getTemplateInfo,
  getBatch,
  listBatches,
  startImport,
  cancelBatch,
  retryBatch,
  deleteBatch,
  launchBatchCampaigns,
};
