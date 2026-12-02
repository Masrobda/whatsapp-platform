// api/src/services/socadel-invoice-report.service2.js
// Rapport Top Management - Distribution des factures Socadel par WhatsApp
// Destinataires : PCA, DG, DCO, DORE, Directeurs Régionaux, Délégués Commerciaux
// Périmètre : factures du cycle/année (émission à venir) de mysql_invoices_all,
// rapprochées des paiements oracle_payments (num_rec = numero_facture).
// STRUCTURE : 8 points uniquement, orienté business / décision.
'use strict';

const fs = require('fs');
const nodemailer = require('nodemailer');
const { query, getClient } = require('../config/database');
const PG_TIMEOUT_MS = parseInt(process.env.SOCADEL_INVOICE_PG_TIMEOUT_MS || '240000', 10);
const logger = require('../utils/logger');
const { syncInvoicePhones } = require('../scripts/sync-invoice-phones.cron');

const QUERY_TIMEOUT_MS = parseInt(process.env.SOCADEL_INVOICE_QUERY_TIMEOUT_MS || '90000', 10);
const TARGET_SUCCESS = parseFloat(process.env.SOCADEL_INVOICE_TARGET_SUCCESS || '80'); // DCO : 80% du MONTANT global généré doit être distribué
const TARGET_RECOUV = parseFloat(process.env.SOCADEL_INVOICE_TARGET_RECOUV || '60');
const FOCUS_CATEGORY = (process.env.SOCADEL_INVOICE_FOCUS_CATEGORY || 'CCOM').toUpperCase();

/* ── Helpers ── */
const nbsp = (s) => String(s).replace(/[\u202f\u00a0]/g, '\u00a0');
const fmt = (n) => nbsp(Math.round(Number(n || 0)).toLocaleString('fr-FR'));
const fmtPct = (n) => nbsp(`${Number(n || 0).toFixed(1).replace('.', ',')} %`);
const fmtDec = (n, d = 1) => Number(n || 0).toFixed(d).replace('.', ',');
const money = (n) => {
  const v = Number(n || 0);
  if (v >= 1e9) return nbsp(`${(v / 1e9).toFixed(2).replace('.', ',')} Md FCFA`);
  if (v >= 1e6) return nbsp(`${(v / 1e6).toFixed(1).replace('.', ',')} M FCFA`);
  return nbsp(`${fmt(v)} FCFA`);
};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function pct(num, den) { if (!den || den <= 0) return 0; return Math.round((Number(num) / Number(den)) * 1000) / 10; }
const pad = (n) => String(n).padStart(2, '0');
function toDay(v) { if (v instanceof Date) return v; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v)); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(v); }
const ymd = (v) => { const d = toDay(v); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dm = (v) => { if (!v) return '—'; const d = toDay(v); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout ${label} ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function runLimited(tasks, limit = 2) {
  const results = new Array(tasks.length); let idx = 0;
  const worker = async () => { while (true) { const i = idx++; if (i >= tasks.length) return; results[i] = await tasks[i](); } };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
async function step(label, fn, fallback) {
  const t0 = Date.now();
  try { const r = await withTimeout(fn(), QUERY_TIMEOUT_MS, label); logger.info(`[SOCADEL-INVOICE] ${label} OK (+${Date.now() - t0}ms)`); return r; }
  catch (err) { console.error(`[SOCADEL-INVOICE] ${label} ÉCHEC: ${err.message}`); if (fallback === undefined) throw err; return fallback; }
}

/* ── SQL ── */
const BASE = `
WITH t AS (SELECT (NOW() AT TIME ZONE 'Africa/Douala')::date AS today),
w_set AS (
  SELECT DISTINCT TRIM(contract_number) AS contrat
  FROM whatsapp_valid_contacts
  WHERE contract_number IS NOT NULL AND TRIM(contract_number) <> ''
),
d_set AS (
  SELECT DISTINCT TRIM(numero_contrat) AS contrat
  FROM db_client_valid
  WHERE numero_contrat IS NOT NULL AND TRIM(numero_contrat) <> ''
),
r AS (
  SELECT
    COALESCE(NULLIF(i.region, ''), 'Non renseigné') AS region,
    COALESCE(NULLIF(i.agence, ''), 'Non renseigné') AS agence,
    COALESCE(NULLIF(i.categorie, ''), 'Non renseigné') AS categorie,
    i.nom_client, i.numero_contrat, i.numero_facture, i.telephone,
    COALESCE(i.montant, 0)::float8 AS montant,
    i.due_date, i.date_creation,
    COALESCE(i.whatsapp_status, 'pending') AS st,
    i.whatsapp_sent_at AS sent_at,
    i.whatsapp_error AS err,
    (i.contact_ws_status = 'valid') AS is_valid,
    (p.num_rec IS NOT NULL AND COALESCE(p.montant_paye, 0) > 0) AS paid,
    COALESCE(p.montant_paye, 0)::float8 AS montant_paye,
    CASE WHEN p.date_paiement ~ '^[0-9]{2}/[0-9]{2}/[0-9]{2}$' THEN to_date(p.date_paiement, 'DD/MM/YY') END AS pay_date,
    (i.whatsapp_sent_at AT TIME ZONE 'Africa/Douala')::date AS sent_day
  FROM mysql_invoices_all i
  LEFT JOIN oracle_payments p ON p.num_rec = i.numero_facture
  WHERE i.cycle = $1 AND i.annee = $2
),
b AS (
  SELECT r.*, t.today,
    (r.st IN ('delivered', 'read')) AS delivered,
    (w_set.contrat IS NOT NULL OR d_set.contrat IS NOT NULL) AS is_ws_valid
  FROM r
  CROSS JOIN t
  LEFT JOIN w_set ON w_set.contrat = TRIM(r.numero_contrat)
  LEFT JOIN d_set ON d_set.contrat = TRIM(r.numero_contrat)
)`;

async function runLong(sql, params = []) {
  const client = await getClient();
  const timeoutMs = Math.max(1000, Number(PG_TIMEOUT_MS) || 240000);
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const res = await client.query(sql, params);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

const METRICS = `
  COUNT(*)::int AS total,
  COALESCE(SUM(montant), 0)::float8 AS montant,
  COUNT(*) FILTER (WHERE is_ws_valid)::int AS valides,
  COUNT(*) FILTER (WHERE delivered)::int AS distribuees,
  COUNT(*) FILTER (WHERE st = 'failed')::int AS echecs,
  COALESCE(SUM(montant) FILTER (WHERE delivered), 0)::float8 AS montant_distribue,
  COUNT(*) FILTER (WHERE delivered AND paid)::int AS payees,
  COALESCE(SUM(montant_paye) FILTER (WHERE delivered AND paid), 0)::float8 AS montant_paye,
  COALESCE(SUM(montant) FILTER (WHERE delivered AND paid), 0)::float8 AS montant_fact_payees`;

const SUM_KEYS = ['total', 'montant', 'valides', 'distribuees', 'echecs', 'montant_distribue', 'payees', 'montant_paye'];

function enrich(r) {
  const o = { ...r };
  o.tx_valide = pct(r.valides, r.total);
  o.tx_succes = pct(r.montant_distribue, r.montant);
  o.tx_montant_distribue = o.tx_succes;
  o.tx_succes_vol = pct(r.distribuees, r.valides);
  o.ecart_objectif = Math.round((o.tx_succes - TARGET_SUCCESS) * 10) / 10;
  o.non_distribuees = Number(r.total || 0) - Number(r.distribuees || 0);
  o.montant_non_distribue = Number(r.montant || 0) - Number(r.montant_distribue || 0);
  o.tx_montant_non_distribue = pct(o.montant_non_distribue, r.montant);
  o.montant_manquant_objectif = Math.max(0, (TARGET_SUCCESS / 100) * Number(r.montant || 0) - Number(r.montant_distribue || 0));
  o.tx_paiement = pct(r.payees, r.distribuees);
  o.tx_recouv = Math.min(100, pct(r.montant_paye, r.montant_distribue));
  o.tx_recouv_global = Math.min(100, pct(r.montant_paye, r.montant));
  o.ecart_recouv = Math.round((o.tx_recouv - TARGET_RECOUV) * 10) / 10;
  return o;
}
function sumRows(rows) {
  const s = Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
  for (const r of rows) for (const k of SUM_KEYS) s[k] += Number(r[k] || 0);
  return enrich(s);
}
const run = async (sql, params) => (await query(sql, params)).rows;

/* ── Cycle ── */
const todayDouala = () => new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10);
function cycleForDate(ymdStr) { const [y, m, d] = ymdStr.split('-').map(Number); if (d >= 6) return { annee: y, cycle: m }; return m === 1 ? { annee: y - 1, cycle: 12 } : { annee: y, cycle: m - 1 }; }
function cycleBounds(annee, cycle) { const start = new Date(Date.UTC(annee, cycle - 1, 6)); const end = new Date(Date.UTC(annee, cycle, 5)); return { start, end, length: Math.round((end - start) / 86400000) + 1 }; }
const periodOf = (annee, cycle) => annee * 100 + cycle;
const prevPeriodOf = (annee, cycle) => (cycle === 1 ? periodOf(annee - 1, 12) : periodOf(annee, cycle - 1));
const cycleDayOf = (ymdStr, annee, cycle) => Math.floor((Date.parse(ymdStr) - cycleBounds(annee, cycle).start.getTime()) / 86400000) + 1;
const dmUtc = (d) => `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`;

async function resolveCycle(opts = {}) {
  const y = opts.annee || process.env.SOCADEL_INVOICE_YEAR;
  const c = opts.cycle || process.env.SOCADEL_INVOICE_CYCLE;
  if (y && c) return { annee: +y, cycle: +c };
  const exists = async (k) => (await query('SELECT 1 FROM mysql_invoices_all WHERE cycle = $1 AND annee = $2 LIMIT 1', [k.cycle, k.annee])).rows.length > 0;
  const cand = cycleForDate(opts.today || todayDouala());
  if (await exists(cand)) return cand;
  if (!opts.final) { const prev = cand.cycle === 1 ? { annee: cand.annee - 1, cycle: 12 } : { annee: cand.annee, cycle: cand.cycle - 1 }; if (await exists(prev)) return prev; }
  const r = await query(`SELECT annee, cycle FROM mysql_invoices_all WHERE annee IS NOT NULL AND cycle IS NOT NULL ORDER BY annee DESC, cycle DESC LIMIT 1`);
  if (!r.rows[0]) throw new Error('Aucune facture trouvée dans mysql_invoices_all');
  return { annee: r.rows[0].annee, cycle: r.rows[0].cycle };
}

/* ── Historique ── */
let _historyReady = null;
function ensureHistoryTable() {
  if (!_historyReady) {
    _historyReady = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS socadel_invoice_kpi_history (id bigserial PRIMARY KEY, period integer NOT NULL, annee integer NOT NULL, cycle integer NOT NULL, snapshot_type text NOT NULL CHECK (snapshot_type IN ('daily', 'final')), cycle_day integer NOT NULL, snapshot_date date NOT NULL, taken_at timestamptz NOT NULL DEFAULT now(), kpis jsonb NOT NULL)`);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_kpi_hist_daily ON socadel_invoice_kpi_history (period, cycle_day) WHERE snapshot_type = 'daily'`);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_kpi_hist_final ON socadel_invoice_kpi_history (period) WHERE snapshot_type = 'final'`);
    })().catch((err) => { _historyReady = null; throw err; });
  }
  return _historyReady;
}
async function loadHistory(p, cycleDay) {
  await ensureHistoryTable();
  const finals = await run(`SELECT period, snapshot_date, kpis FROM socadel_invoice_kpi_history WHERE snapshot_type = 'final' ORDER BY period DESC LIMIT 8`, []);
  const prev = prevPeriodOf(p.annee, p.cycle);
  const dailyRef = await run(`SELECT snapshot_type, cycle_day, snapshot_date, kpis FROM socadel_invoice_kpi_history WHERE period = $1 AND snapshot_type = 'daily' AND cycle_day BETWEEN $2::int - 2 AND $2::int ORDER BY ABS(cycle_day - $2::int) ASC, cycle_day DESC LIMIT 1`, [prev, cycleDay]);
  let r = dailyRef[0];
  if (!r) { const { length } = cycleBounds(p.annee, p.cycle); if (cycleDay >= length - 5) { const f = await run(`SELECT snapshot_type, cycle_day, snapshot_date, kpis FROM socadel_invoice_kpi_history WHERE period = $1 AND snapshot_type = 'final' LIMIT 1`, [prev]); r = f[0]; } }
  return { finals, ref: r ? { period: prev, type: r.snapshot_type, cycleDay: r.cycle_day, date: r.snapshot_date, kpis: r.kpis } : null };
}
function kpiValues(g) {
  const num = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
  return { total: num(g.total), montant: num(g.montant), valides: num(g.valides), tx_valide: num(g.tx_valide), distribuees: num(g.distribuees), tx_succes: num(g.tx_succes), tx_succes_vol: num(g.tx_succes_vol), montant_distribue: num(g.montant_distribue), montant_non_distribue: num(g.montant_non_distribue), payees: num(g.payees), montant_paye: num(g.montant_paye), tx_recouv: num(g.tx_recouv), tx_recouv_global: num(g.tx_recouv_global), tx_paiement: num(g.tx_paiement) };
}
async function saveSnapshot(data, { final = false } = {}) {
  await ensureHistoryTable();
  const { length } = cycleBounds(data.annee, data.cycle);
  if (!final && (data.cycleDay < 1 || data.cycleDay > length)) return { saved: false, reason: `jour ${data.cycleDay} hors du cycle` };
  const kpis = kpiValues(data.global);
  const params = [data.period, data.annee, data.cycle, data.cycleDay, todayDouala(), JSON.stringify(kpis)];
  if (final) await query(`INSERT INTO socadel_invoice_kpi_history (period, annee, cycle, snapshot_type, cycle_day, snapshot_date, kpis) VALUES ($1, $2, $3, 'final', $4, $5, $6::jsonb) ON CONFLICT (period) WHERE snapshot_type = 'final' DO UPDATE SET cycle_day = EXCLUDED.cycle_day, snapshot_date = EXCLUDED.snapshot_date, taken_at = now(), kpis = EXCLUDED.kpis`, params);
  else await query(`INSERT INTO socadel_invoice_kpi_history (period, annee, cycle, snapshot_type, cycle_day, snapshot_date, kpis) VALUES ($1, $2, $3, 'daily', $4, $5, $6::jsonb) ON CONFLICT (period, cycle_day) WHERE snapshot_type = 'daily' DO UPDATE SET snapshot_date = EXCLUDED.snapshot_date, taken_at = now(), kpis = EXCLUDED.kpis`, params);
  return { saved: true, type: final ? 'final' : 'daily', period: data.period, cycleDay: data.cycleDay };
}
async function backfillHistory() {
  await ensureHistoryTable();
  const periods = await run(`SELECT DISTINCT annee, cycle FROM mysql_invoices_all WHERE annee IS NOT NULL AND cycle IS NOT NULL ORDER BY annee, cycle`, []);
  const done = new Set((await run(`SELECT period FROM socadel_invoice_kpi_history WHERE snapshot_type = 'final'`, [])).map((r) => r.period));
  const today = todayDouala(); const out = [];
  for (const k of periods) {
    const period = periodOf(k.annee, k.cycle); const { end } = cycleBounds(k.annee, k.cycle);
    if (done.has(period) || end.toISOString().slice(0, 10) >= today) continue;
    const g = enrich(await fetchGlobal(k));
    const kpis = kpiValues(g);
    await query(`INSERT INTO socadel_invoice_kpi_history (period, annee, cycle, snapshot_type, cycle_day, snapshot_date, kpis) VALUES ($1, $2, $3, 'final', $4, $5, $6::jsonb) ON CONFLICT (period) WHERE snapshot_type = 'final' DO NOTHING`, [period, k.annee, k.cycle, cycleBounds(k.annee, k.cycle).length, end.toISOString().slice(0, 10), JSON.stringify({ ...kpis, backfill: true })]);
    out.push(period);
  }
  return { periods: out };
}

/* ── Fetchers ── */
async function fetchGlobal(p) {
  const rows = await runLong(
    `${BASE} SELECT ${METRICS}, (SELECT today FROM t) AS today, COUNT(DISTINCT numero_contrat)::int AS contrats, COUNT(*) FILTER (WHERE NOT is_ws_valid)::int AS invalides FROM b`,
    [p.cycle, p.annee]
  );
  return rows[0];
}

const fetchErrors = (p) => runLong(`${BASE}
  SELECT CASE
    WHEN err IS NULL OR err = '' THEN 'Cause non renseignée'
    WHEN err ILIKE '%Délai minimum de 24 heures%' OR err ILIKE '%délai minimum%' THEN 'Délai minimum 24 h non respecté'
    WHEN err ILIKE '%Spam Rate limit%' OR err ILIKE '%rate limit%' OR err ILIKE '%130429%' OR err ILIKE '%throttl%' THEN 'Limite de débit / spam'
    WHEN err ILIKE '%stop receiving marketing%' OR err ILIKE '%opt-out%' OR err ILIKE '%131050%' OR err ILIKE '%block%' THEN 'Bloqué / désabonné (marketing)'
    WHEN err ILIKE '%restricted it for higher quality%' THEN 'Restriction qualité'
    WHEN err ILIKE '%not a valid%' OR err ILIKE '%invalid%' OR err ILIKE '%131026%' OR err ILIKE '%not registered%' THEN 'Numéro invalide'
    WHEN err ILIKE '%part of an experiment%' THEN 'Numéro en expérience '
    WHEN err ILIKE '%Service temporarily unavailable%' OR err ILIKE '%502%' OR err ILIKE '%timeout%' OR err ILIKE '%network%' OR err ILIKE '%unavailable%' THEN 'Erreur technique / réseau'
    WHEN err ILIKE '%Media upload%' OR err ILIKE '%template%' THEN 'Erreur média / modèle'
    ELSE 'Autre cause' END AS cause,
    COUNT(*)::int AS nb, COALESCE(SUM(montant),0)::float8 AS montant
  FROM b WHERE st = 'failed' GROUP BY 1 ORDER BY nb DESC`, [p.cycle, p.annee]);

const fetchNonDistribueesDetail = (p) => runLong(`${BASE} SELECT nom_client, numero_contrat, agence, region, categorie, montant, st, err FROM b WHERE NOT delivered ORDER BY montant DESC LIMIT 10`, [p.cycle, p.annee]);

const fetchDaily = (p) =>
  runLong(
    `${BASE},
    d AS (SELECT generate_series(GREATEST((SELECT today FROM t) - 30, COALESCE((SELECT MIN(sent_day) FROM b), (SELECT today FROM t))), (SELECT today FROM t), '1 day'::interval)::date AS jour),
    s AS (SELECT sent_day AS jour, COUNT(*) FILTER (WHERE delivered)::int AS distribuees, COALESCE(SUM(montant) FILTER (WHERE delivered), 0)::float8 AS montant_distribue FROM b WHERE sent_day IS NOT NULL GROUP BY 1),
    pm AS (SELECT pay_date AS jour, COUNT(*)::int AS payees, COALESCE(SUM(montant_paye), 0)::float8 AS montant_paye FROM b WHERE paid AND pay_date IS NOT NULL GROUP BY 1)
    SELECT d.jour, COALESCE(s.distribuees, 0) AS distribuees, COALESCE(s.montant_distribue, 0) AS montant_distribue, COALESCE(pm.payees, 0) AS payees, COALESCE(pm.montant_paye, 0) AS montant_paye FROM d LEFT JOIN s ON s.jour = d.jour LEFT JOIN pm ON pm.jour = d.jour ORDER BY d.jour`,
    [p.cycle, p.annee]
  );

async function fetchValidClients() {
  const rows = await runLong(`
    WITH contacts AS (
      SELECT DISTINCT TRIM(service_no) AS service_no,
             NULLIF(TRIM(numero_telephone), '') AS phone
      FROM socadel_contacts
      WHERE service_no IS NOT NULL AND TRIM(service_no) <> ''
    ),
    valides_phones AS (
      SELECT DISTINCT NULLIF(TRIM(telephone), '') AS phone
      FROM db_client_valid
      WHERE telephone IS NOT NULL AND TRIM(telephone) <> ''
    ),
    confirmes AS (
      SELECT DISTINCT c.service_no
      FROM contacts c
      INNER JOIN valides_phones v ON v.phone = c.phone
    ),
    valides_contrats AS (
      SELECT COUNT(DISTINCT TRIM(numero_contrat))::int AS nb
      FROM db_client_valid
      WHERE numero_contrat IS NOT NULL AND TRIM(numero_contrat) <> ''
    ),
    all_phones AS (
      SELECT phone FROM valides_phones
      UNION
      SELECT phone FROM contacts WHERE phone IS NOT NULL
    )
    SELECT
      (SELECT COUNT(*)::int FROM contacts)       AS cible,
      (SELECT COUNT(*)::int FROM confirmes)      AS confirmes,
      (SELECT nb                   FROM valides_contrats) AS valides,
      (SELECT COUNT(*)::int FROM all_phones)     AS total_unique
  `);
  const r = rows[0] || {};
  return {
    cible: Number(r.cible || 0),
    confirmes: Number(r.confirmes || 0),
    valides: Number(r.valides || 0),
    total_unique: Number(r.total_unique || 0),
    reste_a_collecter: Math.max(0, Number(r.cible || 0) - Number(r.total_unique || 0)),
  };
}

async function fetchDim(p, expr, { where = '', extra = [] } = {}) {
  const rows = await runLong(
    `${BASE} SELECT ${expr} AS label, ${METRICS} FROM b ${where ? `WHERE ${where}` : ''} GROUP BY 1 ORDER BY montant DESC`,
    [p.cycle, p.annee, ...extra]
  );
  return rows.map(enrich);
}

/* ── Assemblage ── */
async function buildReportData(opts = {}) {
  const t0 = Date.now();
  if (!opts.skipSync) {
    try { const sync = await syncInvoicePhones(); logger.info(`[SOCADEL-INVOICE] Pré-sync OK : ${sync.rowCount} resync, ${sync.flagged} flaggées 'valid'`); }
    catch (err) { logger.error(`[SOCADEL-INVOICE] Pré-sync ÉCHEC: ${err.message} — rapport poursuivi`); }
  }
  const today = todayDouala();
  const p = await resolveCycle({ ...opts, today });
  const period = periodOf(p.annee, p.cycle);
  const bounds = cycleBounds(p.annee, p.cycle);
  const cycleDay = cycleDayOf(today, p.annee, p.cycle);
  const tasks = [
    () => step('global', () => fetchGlobal(p)),
    () => step('causes échecs', () => fetchErrors(p), []),
    () => step('non distribuées détail', () => fetchNonDistribueesDetail(p), []),
    () => step('journalier', () => fetchDaily(p), []),
    () => step('catégories', () => fetchDim(p, 'categorie'), []),
    () => step('régions', () => fetchDim(p, 'region'), []),
    () => step('focus CCOM par région', () => fetchDim(p, 'region', { where: 'UPPER(categorie) = $3', extra: [FOCUS_CATEGORY] }), []),
    () => step('clients valides', () => fetchValidClients(), { cible: 0, valides: 0, confirmes: 0, total_unique: 0, reste_a_collecter: 0 }),
    () => step('historique', () => loadHistory(p, cycleDay), { finals: [], ref: null }),
  ];
  const [globalRow, errors, nonDistDetail, daily, byCategorie, byRegion, focusRegion, validClients, history] = await runLimited(tasks, 2);
  const global = enrich(globalRow);
  let cumDist = 0;
  const dailyCum = (daily || []).map((d) => { cumDist += Number(d.montant_distribue || 0); return { ...d, montant_distribue_cum: cumDist, tx_dist_cum: pct(cumDist, global.montant) }; });
  const data = { generatedAt: new Date().toISOString(), cycle: p.cycle, annee: p.annee, period, cycleStart: bounds.start, cycleEnd: bounds.end, cycleLength: bounds.length, cycleDay, isFinal: !!opts.final, today: global.today || today, global, errors, nonDistDetail, daily: dailyCum, byCategorie, byRegion, focusRegion, validClients, history };
  logger.info(`[SOCADEL-INVOICE] données prêtes en ${Date.now() - t0}ms`);
  return data;
}

/* ── Analyse Top Management ── */
function buildInsights(data) {
  const g = data.global; const vc = data.validClients || {};
  const ref = data.history?.ref?.kpis || null;
  const delta = (k) => (ref && ref[k] != null && g[k] != null ? Math.round((g[k] - ref[k]) * 10) / 10 : null);
  const dDist = delta('tx_succes'); const dRecouv = delta('tx_recouv'); const dPaiement = delta('tx_paiement'); const dValide = delta('tx_valide');
  const verdict = g.tx_succes >= TARGET_SUCCESS
    ? `Objectif DCO atteint : <b>${fmtPct(g.tx_succes)}</b> du montant global distribué, soit <b>${money(g.montant_distribue)}</b> sur <b>${money(g.montant)}</b>.`
    : `Objectif DCO <b>non atteint</b> : <b>${fmtPct(g.tx_succes)}</b> du montant global distribué vs objectif <b>${fmtPct(TARGET_SUCCESS)}</b>. Il manque <b>${money(g.montant_manquant_objectif)}</b> à distribuer.`;
  const analyses = {};
  analyses.contacts = g.tx_valide >= 90
    ? `Couverture solide : <b>${fmtPct(g.tx_valide)}</b> des factures ont un contact valide. Le frein n'est plus la collecte, c'est la distribution.`
    : `Couverture à renforcer : <b>${fmtPct(g.tx_valide)}</b> seulement. <b>${fmt(g.invalides)}</b> factures ne peuvent même pas être envoyées. ${vc.reste_a_collecter > 0 ? `Il reste <b>${fmt(vc.reste_a_collecter)}</b> contacts à collecter sur la cible.` : ''}`;
  analyses.distribution = g.tx_succes >= TARGET_SUCCESS
    ? `La distribution sécurise l'essentiel du chiffre : <b>${fmt(g.distribuees)}</b> factures pour <b>${money(g.montant_distribue)}</b>, soit <b>${fmtPct(g.tx_succes)}</b> du montant global.`
    : `Le risque est concentré sur la valeur, pas le volume : <b>${fmtPct(g.tx_succes_vol)}</b> des factures validées en volume, mais seulement <b>${fmtPct(g.tx_succes)}</b> en montant. Les gros montants sont les moins bien distribués.`;
  const cause1 = data.errors?.[0];
  analyses.nonDist = g.montant_non_distribue <= 0
    ? `Aucun montant non distribué. Rien à corriger sur ce cycle.`
    : `Le manque à gagner potentiel est de <b>${money(g.montant_non_distribue)}</b> (${fmtPct(g.tx_montant_non_distribue)} du montant global). ${cause1 ? `Cause n°1 : <b>${esc(cause1.cause.toLowerCase())}</b> — ${fmt(cause1.nb)} factures, ${money(cause1.montant)}.` : ''} ${g.invalides > 0 ? `Dont <b>${fmt(g.invalides)}</b> factures sans contact valide.` : ''}`;
  analyses.paiement = g.tx_recouv >= TARGET_RECOUV
    ? `Le recouvrement suit : <b>${money(g.montant_paye)}</b> encaissés, soit <b>${fmtPct(g.tx_recouv)}</b> du montant distribué et <b>${fmtPct(g.tx_recouv_global)}</b> du montant global.`
    : `Le recouvrement est sous l'objectif : <b>${fmtPct(g.tx_recouv)}</b> du montant distribué vs <b>${fmtPct(TARGET_RECOUV)}</b> attendu. Seulement <b>${fmtPct(g.tx_paiement)}</b> des factures distribuées sont payées. Le problème n'est plus seulement d'envoyer, c'est de faire payer.`;
  const pireRegion = [...(data.byRegion || [])].sort((a, b) => a.tx_succes - b.tx_succes)[0];
  const pireCcom = [...(data.focusRegion || [])].sort((a, b) => a.tx_succes - b.tx_succes)[0];
  const meilleureRegion = [...(data.byRegion || [])].sort((a, b) => b.tx_succes - a.tx_succes)[0];
  analyses.categories = data.byRegion?.length
    ? `Écart régional fort : <b>${esc(meilleureRegion?.label || '')}</b> à <b>${fmtPct(meilleureRegion?.tx_succes)}</b> vs <b>${esc(pireRegion?.label || '')}</b> à <b>${fmtPct(pireRegion?.tx_succes)}</b>. ${pireCcom && pireCcom.tx_succes < TARGET_SUCCESS ? `En CCOM, la région la plus faible est <b>${esc(pireCcom.label)}</b> : <b>${fmtPct(pireCcom.tx_succes)}</b>, ${money(pireCcom.montant_non_distribue)} non distribués.` : `En CCOM, toutes les régions atteignent l'objectif.`}`
    : `Pas assez de données par région sur ce cycle.`;
  analyses.evolution = dDist == null
    ? `Historique en cours de constitution : pas encore de comparaison M-1 fiable.`
    : `Vs M-1 (même jour de cycle) : distribution <b>${dDist >= 0 ? '+' : ''}${fmtDec(dDist)} pt</b>, paiement <b>${dPaiement != null ? `${dPaiement >= 0 ? '+' : ''}${fmtDec(dPaiement)} pt` : 'n.d.'}</b>, recouvrement <b>${dRecouv != null ? `${dRecouv >= 0 ? '+' : ''}${fmtDec(dRecouv)} pt` : 'n.d.'}</b>. ${dDist < 0 ? 'La distribution recule : corriger avant la clôture.' : 'La tendance est favorable : maintenir le rythme.'}`;
  const decisions = [];
  if (g.montant_non_distribue > 0) decisions.push({ constat: `${fmt(g.non_distribuees)} non distribuées / ${money(g.montant_non_distribue)}`, decision: cause1 && /bloqué|désabonné/i.test(cause1.cause) ? 'Basculer les bloqués / désabonnés vers SMS + Email + Agence. Ne plus renvoyer sur WhatsApp.' : 'Relancer les échecs techniques + corriger les numéros en erreur en agence.', proprietaire: 'DCO / DORE', echeance: 'J+7', impact: `Récupérer une partie des ${money(g.montant_non_distribue)}` });
  if (vc.reste_a_collecter > 0 && g.tx_valide < 90) decisions.push({ constat: `${fmt(vc.reste_a_collecter)} contacts à collecter`, decision: 'Campagne de collecte ciblée en agence, quota par région.', proprietaire: 'Directeurs Régionaux', echeance: 'Fin de cycle', impact: '+ couverture WhatsApp' });
  if (g.tx_recouv < TARGET_RECOUV) decisions.push({ constat: `Recouvrement ${fmtPct(g.tx_recouv)} vs objectif ${fmtPct(TARGET_RECOUV)}`, decision: 'Relance personnalisée sur les plus gros montants distribués non payés, par les Délégués Commerciaux.', proprietaire: 'Délégués Commerciaux', echeance: 'J+3', impact: money(g.montant_distribue - g.montant_paye) });
  if (pireCcom && pireCcom.tx_succes < TARGET_SUCCESS) decisions.push({ constat: `CCOM ${esc(pireCcom.label)} : ${fmtPct(pireCcom.tx_succes)}`, decision: `Accompagnement renforcé région ${esc(pireCcom.label)} sur CCOM : audit numéros + relance nominative.`, proprietaire: `Directeur Régional ${esc(pireCcom.label)}`, echeance: 'J+7', impact: money(pireCcom.montant_non_distribue) });
  if (!decisions.length) decisions.push({ constat: 'Tous les objectifs atteints', decision: 'Maintenir le rythme de distribution et de relance.', proprietaire: 'DCO', echeance: 'Fin de cycle', impact: '—' });
  return { verdict, analyses, decisions, deltas: { dDist, dRecouv, dPaiement, dValide } };
}

/* ── Rendu HTML ── */
const FONT = "'Segoe UI',Helvetica,Arial,sans-serif";
const C = { page: '#f1f6f3', dark: '#075e54', mid: '#128c7e', green: '#25d366', soft: '#e7f7ee', softer: '#f6fbf8', border: '#d8e8de', text: '#1f2d27', muted: '#66786f', track: '#e3ece7', amber: '#d97706', red: '#c0392b', redSoft: '#fdecea', grey: '#9aa8a2' };

function buildReportHtml(data) {
  const g = data.global; const ins = buildInsights(data); const vc = data.validClients || {};
  const dateLabelRaw = toDay(data.today).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const dateLabel = dateLabelRaw.charAt(0).toUpperCase() + dateLabelRaw.slice(1);
  const generatedLabel = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Douala' });
  const cell = (o = {}) => `padding:7px;font-size:${o.size || 11}px;text-align:${o.align || 'left'};${o.bold ? 'font-weight:700;' : ''}${o.color ? `color:${o.color};` : ''}${o.bg ? `background:${o.bg};` : ''}`;
  const td = (v, o = {}) => `<td style="${cell(o)}">${v}</td>`;
  const headCell = (align) => `padding:8px 7px;background:${C.dark};color:#ffffff;font-size:10px;font-weight:600;text-align:${align};`;
  const tblStyle = `border-collapse:collapse;border:1px solid ${C.border};font-family:${FONT};color:${C.text};`;
  const zebra = (i) => (i % 2 ? C.softer : '#ffffff');
  const rateColor = (rate, target) => (rate >= target ? C.green : rate >= target - 15 ? C.amber : C.red);
  const tbl = (heads, body, foot = '') => `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="${tblStyle}"><thead><tr>${heads.map(([h, a]) => `<th style="${headCell(a)}">${h}</th>`).join('')}</tr></thead><tbody>${body}${foot}</tbody></table></td></tr>`;
  function progressBar(rate, color, h = 6) { const w = Math.round(Math.min(100, Math.max(0, Number(rate) || 0))); const left = w > 0 ? `<td width="${w}%" bgcolor="${color}" height="${h}" style="font-size:0;">&nbsp;</td>` : ''; const right = w < 100 ? `<td width="${100 - w}%" bgcolor="${C.track}" height="${h}" style="font-size:0;">&nbsp;</td>` : ''; return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:4px;"><tr>${left}${right}</tr></table>`; }
  function sectionTitle(n, title, subtitle) { return `<tr><td style="padding:26px 28px 10px 28px;"><table cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td width="4" bgcolor="${C.green}" style="background:${C.green};">&nbsp;</td><td style="padding-left:12px;font-family:${FONT};"><div style="font-size:15px;font-weight:700;color:${C.dark};">${n}. ${esc(title)}</div>${subtitle ? `<div style="font-size:11px;color:${C.muted};margin-top:2px;">${esc(subtitle)}</div>` : ''}</td></tr></table></td></tr>`; }
  function analyse(text) { return `<tr><td style="padding:0 28px 12px 28px;font-family:${FONT};font-size:12px;line-height:1.6;color:${C.text};background:#ffffff;"><span style="color:${C.dark};font-weight:700;">▸ Analyse : </span>${text}</td></tr>`; }
  function kpi(label, value, sub, color, rate) { return `<td width="25%" valign="top" style="padding:6px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border:1px solid ${C.border};border-top:3px solid ${color};"><tr><td style="padding:12px 14px;font-family:${FONT};"><div style="font-size:11px;color:${C.muted};">${esc(label)}</div><div style="font-size:22px;font-weight:700;color:${C.dark};margin-top:4px;">${value}</div><div style="font-size:10.5px;color:${C.muted};margin-top:2px;">${sub}</div>${rate != null ? progressBar(rate, color, 6) : ''}</td></tr></table></td>`; }
  function kpiRow(cards) { return `<tr><td style="padding:0 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cards.map((c) => kpi(c[0], c[1], c[2], c[3], c[4])).join('')}</tr></table></td></tr>`; }
  const rateCell = (rate, target, bg) => `<td style="${cell({ align: 'right', bg })}"><span style="font-weight:700;color:${C.dark};">${fmtPct(rate)}</span>${progressBar(rate, rateColor(rate, target), 4)}</td>`;
  const hero = (label, rate, sub, color) => `<td width="50%" valign="top" style="padding:0 6px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.soft};border:1px solid ${C.border};"><tr><td style="padding:16px 18px;font-family:${FONT};"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout:fixed;"><tr><td valign="middle" style="font-size:12px;color:${C.muted};word-wrap:break-word;overflow-wrap:break-word;">${label}</td><td width="120" valign="middle" align="right" nowrap style="font-size:30px;font-weight:700;color:${C.dark};white-space:nowrap;line-height:1;">${fmtPct(rate)}</td></tr></table><div style="font-size:11.5px;color:${C.text};margin-top:4px;line-height:1.5;word-wrap:break-word;overflow-wrap:break-word;">${sub}</div>${progressBar(rate, color, 10)}</td></tr></table></td>`;
  const causeActions = { 'Délai minimum 24 h non respecté': 'Étaler les envois / respecter cooldown 24 h — Technique', 'Limite de débit / spam': 'Étaler + réduire la pression — Technique', 'Bloqué / désabonné (marketing)': 'Basculer SMS / Email / Agence — ne plus renvoyer WhatsApp', 'Restriction qualité Meta': 'Revoir template + qualité — DCO', 'Numéro invalide': 'Recollecte en agence — Directeurs Régionaux', 'Numéro en expérience Meta': 'Exclure temporairement — Technique', 'Erreur technique / réseau': 'Équipe technique', 'Erreur média / modèle': 'Vérifier template / média — Technique', 'Autre cause': 'À qualifier — DCO', 'Cause non renseignée': 'À qualifier — compléter le log' };
  const causesTable = tbl(
    [['Cause de non-distribution', 'left'], ['Factures', 'right'], ['Montant concerné', 'right'], ['Action à entreprendre', 'left']],
    (data.errors || []).map((e, i) => `<tr>${td(esc(e.cause), { bg: zebra(i), bold: true })}${td(fmt(e.nb), { align: 'right', bg: zebra(i), bold: true, color: C.dark })}${td(money(e.montant), { align: 'right', bg: zebra(i) })}${td(esc(causeActions[e.cause] || 'À qualifier'), { bg: zebra(i) })}</tr>`).join('') +
    `<tr>${td('Sans contact valide (jamais envoyé)', { bold: true, bg: C.soft })}${td(fmt(g.invalides), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td('—', { align: 'right', bg: C.soft })}${td('Collecte en agence — quota par région', { bg: C.soft })}</tr>`,
    `<tr>${td('TOTAL NON DISTRIBUÉES', { bold: true, bg: C.soft, color: C.dark })}${td(fmt(g.non_distribuees), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td(money(g.montant_non_distribue), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td(`${fmtPct(g.tx_montant_non_distribue)} du montant global`, { bg: C.soft })}</tr>`
  );

  const dimBody = (rows) => rows.map((r, i) => `<tr>${td(esc(r.label), { bg: zebra(i), bold: true })}${td(fmt(r.total), { align: 'right', bg: zebra(i) })}${td(money(r.montant), { align: 'right', bg: zebra(i) })}${td(fmt(r.distribuees), { align: 'right', bg: zebra(i) })}${rateCell(r.tx_succes, TARGET_SUCCESS, zebra(i))}${td(money(r.montant_distribue), { align: 'right', bg: zebra(i) })}${td(money(r.montant_non_distribue), { align: 'right', bg: zebra(i), bold: true, color: C.red })}${td(money(r.montant_paye), { align: 'right', bg: zebra(i) })}${rateCell(r.tx_recouv, TARGET_RECOUV, zebra(i))}${td(fmtPct(r.tx_paiement), { align: 'right', bg: zebra(i) })}</tr>`).join('');
  const dimHeads = [['Libellé', 'left'], ['Factures', 'right'], ['Montant global', 'right'], ['Distribuées', 'right'], ['Taux distrib. (montant)', 'right'], ['Montant distribué', 'right'], ['Montant NON distribué', 'right'], ['Montant payé', 'right'], ['Recouvrement', 'right'], ['Taux paiement', 'right']];
  const dimFoot = (rows) => { const s = sumRows(rows); return `<tr>${td('TOTAL', { bold: true, bg: C.soft, color: C.dark })}${td(fmt(s.total), { align: 'right', bold: true, bg: C.soft })}${td(money(s.montant), { align: 'right', bold: true, bg: C.soft })}${td(fmt(s.distribuees), { align: 'right', bold: true, bg: C.soft })}${td(fmtPct(s.tx_succes), { align: 'right', bold: true, bg: C.soft })}${td(money(s.montant_distribue), { align: 'right', bold: true, bg: C.soft })}${td(money(s.montant_non_distribue), { align: 'right', bold: true, bg: C.soft, color: C.red })}${td(money(s.montant_paye), { align: 'right', bold: true, bg: C.soft })}${td(fmtPct(s.tx_recouv), { align: 'right', bold: true, bg: C.soft })}${td(fmtPct(s.tx_paiement), { align: 'right', bold: true, bg: C.soft })}</tr>`; };

  const H = data.history || { finals: [] };
  const cols = (H.finals || []).filter((f) => f.period !== data.period).map((f) => ({ period: f.period, k: f.kpis || {} })).sort((a, b) => a.period - b.period).slice(-5);
  cols.push({ period: data.period, k: kpiValues(g), live: true });
  const v = (x, f) => (x == null || Number.isNaN(Number(x)) ? '—' : f(Number(x)));
  const evoRows = [
    ['Taux de distribution (montant) vs objectif 80%', (k) => v(k.tx_succes, fmtPct)],
    ['Montant distribué', (k) => v(k.montant_distribue, money)],
    ['Montant NON distribué', (k) => v(k.montant_non_distribue, money)],
    ['Taux de paiement', (k) => v(k.tx_paiement, fmtPct)],
    ['Taux de recouvrement vs objectif 60%', (k) => v(k.tx_recouv, fmtPct)],
    ['Montant payé', (k) => v(k.montant_paye, money)],
  ];
  const evoBody = evoRows.map(([label, fn], i) => `<tr>${td(esc(label), { bg: zebra(i), bold: true })}${cols.map((c) => td(fn(c.k), { align: 'right', bg: c.live ? C.soft : zebra(i), bold: true })).join('')}</tr>`).join('');
  const evoTable = tbl([['Évolution par clôture', 'left'], ...cols.map((c) => [`${c.period}${c.live ? ' (en cours)' : ''}`, 'right'])], evoBody);
  const lastDays = (data.daily || []).filter((d) => d.distribuees > 0 || d.montant_distribue_cum > 0).slice(-14);
  const maxCum = Math.max(1, ...lastDays.map((d) => d.montant_distribue_cum));
  const barDays = lastDays.map((d) => { const h = Math.max(2, Math.round((d.montant_distribue_cum / maxCum) * 70)); const col = d.tx_dist_cum >= TARGET_SUCCESS ? C.green : d.tx_dist_cum >= TARGET_SUCCESS - 15 ? C.amber : C.red; return `<td valign="bottom" align="center" style="padding:0 2px;font-family:${FONT};"><div style="font-size:8px;color:${C.muted};">${fmtPct(d.tx_dist_cum)}</div><table cellpadding="0" cellspacing="0" align="center"><tr><td width="16" height="${h}" bgcolor="${col}" style="font-size:0;">&nbsp;</td></tr></table><div style="font-size:8px;color:${C.muted};margin-top:3px;">${dm(d.jour)}</div></td>`; }).join('');
  const intraCycle = lastDays.length ? `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.softer};border:1px solid ${C.border};"><tr><td style="padding:10px 14px 6px 14px;font-family:${FONT};font-size:11.5px;font-weight:700;color:${C.dark};">Taux de distribution cumulé (montant) — jour par jour, vs objectif 80%</td></tr><tr><td style="padding:6px 14px 10px 14px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${barDays}</tr></table></td></tr></table></td></tr>` : '';

  const cycleLabel = `Cycle ${data.cycle}/${data.annee} · du ${dmUtc(data.cycleStart)} au ${dmUtc(data.cycleEnd)} · J${data.cycleDay}/${data.cycleLength}`;
  const verdictBg = g.tx_succes >= TARGET_SUCCESS ? C.green : C.red;
  const verdictLabel = g.tx_succes >= TARGET_SUCCESS ? 'OBJECTIF ATTEINT' : 'OBJECTIF NON ATTEINT';

  const html = `<!DOCTYPE html>
<html lang="fr"><head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${data.isFinal ? 'Rapport final — ' : ''}Distribution des factures WhatsApp — Cycle ${data.cycle}/${data.annee}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};">
<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
<tr><td align="center" style="padding:20px 8px;">
<table width="900" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:900px;max-width:900px;background:#ffffff;border:1px solid ${C.border};">
  <tr><td bgcolor="${C.dark}" style="background:${C.dark};padding:26px 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle" style="font-family:${FONT};">
        <div style="font-size:12px;color:#b9e8cf;">SOCADEL · Distribution WhatsApp · Top Management</div>
        <div style="font-size:24px;font-weight:700;color:#ffffff;margin-top:6px;">Rapport de distribution des factures par WhatsApp</div>
        <div style="font-size:12px;color:#d6f3e3;margin-top:4px;">${esc(cycleLabel)} · Objectif distribution ${fmtPct(TARGET_SUCCESS)} du montant · Objectif recouvrement ${fmtPct(TARGET_RECOUV)}</div>
      </td>
      <td valign="middle" align="right" style="font-family:${FONT};">
        <div style="font-size:11px;color:#b9e8cf;">Situation au</div>
        <div style="font-size:15px;font-weight:600;color:#ffffff;margin-top:4px;">${esc(dateLabel)}</div>
        ${data.isFinal ? `<div style="margin-top:8px;"><span style="display:inline-block;background:${C.green};color:${C.dark};font-size:11px;font-weight:700;padding:3px 10px;">RAPPORT FINAL · CLÔTURE</span></div>` : ''}
      </td></tr></table>
  </td></tr>
  <tr><td bgcolor="${C.green}" style="background:${C.green};height:4px;font-size:0;">&nbsp;</td></tr>

  <tr><td style="padding:22px 22px 6px 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${hero('Taux de distribution (montant)', g.tx_succes, `<b>${money(g.montant_distribue)}</b> sur <b>${money(g.montant)}</b> · écart <b>${fmtDec(g.ecart_objectif)} pt</b> vs objectif`, verdictBg)}
    ${hero('Taux de recouvrement', g.tx_recouv, `<b>${money(g.montant_paye)}</b> sur <b>${money(g.montant_distribue)}</b> distribués · <b>${fmtPct(g.tx_recouv_global)}</b> du montant global`, C.dark)}
  </tr></table></td></tr>

  <tr><td style="padding:14px 28px 0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};border-left:4px solid ${verdictBg};background:${C.softer};"><tr><td style="padding:14px 18px;font-family:${FONT};font-size:13px;line-height:1.6;color:${C.text};"><b style="color:${C.dark};">${verdictLabel} — </b>${ins.verdict}</td></tr></table></td></tr>

  ${sectionTitle('', 'Décisions à prendre', 'Constat → Décision → Propriétaire → Échéance → Impact')}
  ${tbl([['Constat chiffré', 'left'], ['Décision proposée', 'left'], ['Propriétaire', 'left'], ['Échéance', 'left'], ['Impact attendu', 'left']], ins.decisions.map((d, i) => `<tr>${td(esc(d.constat), { bg: zebra(i), bold: true })}${td(esc(d.decision), { bg: zebra(i) })}${td(esc(d.proprietaire), { bg: zebra(i), bold: true })}${td(esc(d.echeance), { bg: zebra(i) })}${td(esc(d.impact), { bg: zebra(i), bold: true, color: C.dark })}</tr>`).join(''))}

  ${sectionTitle(1, 'Contacts validés', 'Combien de contacts validés, quel taux de couverture')}
  ${kpiRow([[ 'Contacts validés (factures)', fmt(g.valides), `${fmt(g.invalides)} sans contact valide`, C.mid, g.tx_valide ], [ 'Taux de couverture', fmtPct(g.tx_valide), `Valides / ${fmt(g.total)} factures`, rateColor(g.tx_valide, 90), g.tx_valide ], [ 'Cible WhatsApp à couvrir', fmt(vc.cible || 0), `Confirmés : ${fmt(vc.total_unique)}`, C.dark, null ], [ 'Reste à collecter', fmt(vc.reste_a_collecter), 'Cible − contacts uniques', vc.reste_a_collecter > 0 ? C.amber : C.green, null ]])}
  ${analyse(ins.analyses.contacts)}

  ${sectionTitle(2, 'Factures générées', 'Combien de factures, pour quel montant global')}
  ${kpiRow([[ 'Factures générées', fmt(g.total), `${fmt(g.contrats)} contrats`, C.dark, null ], [ 'Montant global généré', money(g.montant), `Cycle ${data.cycle}/${data.annee}`, C.dark, null ], [ 'Montant moyen par facture', money(g.total ? g.montant / g.total : 0), 'Montant global / Factures', C.mid, null ], [ 'Contacts validés', fmt(g.valides), `${fmtPct(g.tx_valide)} du total`, C.mid, g.tx_valide ]])}
  ${analyse(`Base de calcul de tout le rapport : <b>${fmt(g.total)}</b> factures pour <b>${money(g.montant)}</b>. C'est sur ce montant global que se juge l'objectif DCO de <b>${fmtPct(TARGET_SUCCESS)}</b>.`)}

  ${sectionTitle(3, 'Factures distribuées', 'Combien, quel taux, quel montant, quel % du global, quel écart vs objectif 80%')}
  ${kpiRow([[ 'Factures distribuées', fmt(g.distribuees), `Taux en volume : ${fmtPct(g.tx_succes_vol)} des validées`, C.green, g.tx_succes_vol ], [ 'Montant distribué', money(g.montant_distribue), `${fmtPct(g.tx_succes)} du montant global`, C.green, g.tx_succes ], [ 'Taux de distribution (montant)', fmtPct(g.tx_succes), `Objectif ${fmtPct(TARGET_SUCCESS)} · écart ${fmtDec(g.ecart_objectif)} pt`, rateColor(g.tx_succes, TARGET_SUCCESS), g.tx_succes ], [ 'Montant manquant pour 80%', money(g.montant_manquant_objectif), g.montant_manquant_objectif > 0 ? 'À distribuer d’ici la clôture' : 'Objectif atteint', g.montant_manquant_objectif > 0 ? C.red : C.green, null ]])}
  ${analyse(ins.analyses.distribution)}

  ${sectionTitle(4, 'Factures NON distribuées', 'Combien, pourquoi, quel montant, quelle action pour corriger')}
  ${kpiRow([[ 'Factures NON distribuées', fmt(g.non_distribuees), `${fmtPct(pct(g.non_distribuees, g.total))} du total généré`, C.red, pct(g.non_distribuees, g.total) ], [ 'Montant NON distribué', money(g.montant_non_distribue), `${fmtPct(g.tx_montant_non_distribue)} du montant global`, C.red, g.tx_montant_non_distribue ], [ 'Échecs techniques (failed)', fmt(g.echecs), 'À relancer ou basculer de canal', C.amber, null ], [ 'Sans contact valide', fmt(g.invalides), 'À collecter en agence', C.amber, null ]])}
  ${analyse(ins.analyses.nonDist)}
  ${causesTable}

  ${sectionTitle(5, 'Factures payées — Paiement & Recouvrement', 'Combien payées, pour quel montant, taux de paiement et taux de recouvrement')}
  ${kpiRow([[ 'Factures payées', fmt(g.payees), `sur ${fmt(g.distribuees)} distribuées`, C.dark, g.tx_paiement ], [ 'Montant payé', money(g.montant_paye), `sur ${money(g.montant_fact_payees)} facturés`, C.dark, null ], [ 'Taux de paiement', fmtPct(g.tx_paiement), 'Payées / Distribuées', rateColor(g.tx_paiement, 50), g.tx_paiement ], [ 'Taux de recouvrement', fmtPct(g.tx_recouv), `Objectif ${fmtPct(TARGET_RECOUV)} · sur global ${fmtPct(g.tx_recouv_global)}`, rateColor(g.tx_recouv, TARGET_RECOUV), g.tx_recouv ]])}
  ${analyse(ins.analyses.paiement)}

  ${sectionTitle(6, 'Comportement par catégorie et par région', 'Où ça marche, où ça bloque — focus CCOM par région')}
  ${analyse(ins.analyses.categories)}
  <tr><td style="padding:0 28px 10px 28px;font-family:${FONT};font-size:12px;font-weight:700;color:${C.dark};">Par catégorie de client</td></tr>
  ${tbl(dimHeads, dimBody(data.byCategorie || []), dimFoot(data.byCategorie || []))}
  <tr><td style="padding:14px 28px 10px 28px;font-family:${FONT};font-size:12px;font-weight:700;color:${C.dark};">Par région</td></tr>
  ${tbl(dimHeads, dimBody(data.byRegion || []), dimFoot(data.byRegion || []))}
  <tr><td style="padding:14px 28px 10px 28px;font-family:${FONT};font-size:12px;font-weight:700;color:${C.dark};">Focus CCOM par région — gros clients, là où se joue le montant</td></tr>
  ${tbl(dimHeads, dimBody(data.focusRegion || []), dimFoot(data.focusRegion || []))}

  ${sectionTitle(7, 'Évolution — Distribution', 'Taux de distribution (montant) vs objectif 80% + montant distribué')}
  ${analyse(`Lecture DCO : le <b>taux</b> dit si on atteint l'objectif, le <b>montant</b> dit combien d'argent est sécurisé. ${ins.deltas.dDist != null ? `Vs M-1 : <b>${ins.deltas.dDist >= 0 ? '+' : ''}${fmtDec(ins.deltas.dDist)} pt</b>.` : 'Pas encore de comparaison M-1 fiable (historique en cours).'}`)}
  ${intraCycle}
  <tr><td style="padding:12px 28px 0 28px;"></td></tr>
  ${evoTable}

  ${sectionTitle(8, 'Évolution — Paiement & Recouvrement', 'Taux de paiement et taux de recouvrement, par clôture')}
  ${analyse(ins.analyses.evolution)}
  ${tbl([['Indicateur', 'left'], ...cols.map((c) => [`${c.period}${c.live ? ' (en cours)' : ''}`, 'right'])], [
    ['Taux de paiement', (k) => v(k.tx_paiement, fmtPct)],
    ['Taux de recouvrement', (k) => v(k.tx_recouv, fmtPct)],
    ['Montant payé', (k) => v(k.montant_paye, money)],
    ['Recouvrement sur montant global', (k) => v(k.tx_recouv_global, fmtPct)],
  ].map(([label, fn], i) => `<tr>${td(esc(label), { bg: zebra(i), bold: true })}${cols.map((c) => td(fn(c.k), { align: 'right', bg: c.live ? C.soft : zebra(i), bold: true })).join('')}</tr>`).join(''))}

  <tr><td style="padding:26px 28px 0 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};background:${C.softer};"><tr>
      <td width="5" bgcolor="${C.green}" style="background:${C.green};">&nbsp;</td>
      <td style="padding:16px 20px;font-family:${FONT};">
        <div style="font-size:10.5px;color:${C.muted};margin-bottom:6px;">Rapport préparé par</div>
        <div style="font-size:15px;font-weight:700;color:${C.dark};">Patrick Tondjou Dontegho</div>
        <div style="font-size:12px;color:${C.text};margin-top:2px;">Assistant Analyse des données</div>
        <div style="font-size:12px;color:${C.mid};font-weight:600;margin-top:2px;">SDFACT · Reporting et qualité de la facturation</div>
        <div style="font-size:11.5px;color:${C.text};margin-top:10px;line-height:1.7;">✉ <a href="mailto:patrick.tondjou@camlight.cm" style="color:${C.dark};text-decoration:none;">patrick.tondjou@camlight.cm</a><br/>☎ <a href="tel:+237690062737" style="color:${C.dark};text-decoration:none;">+237 690 06 27 37</a></div>
      </td></tr></table>
  </td></tr>

  <tr><td style="padding:30px 28px 24px 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${C.border};"><tr><td style="padding-top:12px;font-family:${FONT};font-size:10px;line-height:1.6;color:#8a9a92;">
      Rapport automatique généré le ${esc(generatedLabel)} (heure de Douala) · périmètre : factures du cycle ${data.cycle}/${data.annee} (émission à venir).<br/>
      ${data.isFinal ? 'Rapport final : photo de clôture archivée. ' : ''}Détail CCOM et non distribuées : pièces jointes.
    </td></tr></table>
  </td></tr>
</table></td></tr></table>
</body></html>`;
  return html.replace(/>\s+</g, '><').replace(/\n\s*/g, '');
}

/* ── CSV ── */
function toCsv(headers, rows) {
  const e = (v) => { const s = v == null ? '' : v instanceof Date ? ymd(v) : String(v); return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '\uFEFF' + [headers.map(e).join(';'), ...rows.map((r) => r.map(e).join(';'))].join('\n');
}
function buildNonDistribueesCsv(data) {
  const h = ['Client', 'Contrat', 'Région', 'Catégorie', 'Montant', 'Statut WhatsApp', 'Cause / Erreur'];
  return toCsv(h, (data.nonDistDetail || []).map((r) => [r.nom_client, r.numero_contrat, r.region, r.categorie, r.montant, r.st, r.err || '']));
}
function buildCcomCsv(data) {
  const h = ['Région', 'Factures CCOM', 'Montant CCOM', 'Distribuées', 'Taux distribution montant (%)', 'Montant distribué', 'Montant NON distribué', 'Montant payé', 'Recouvrement (%)', 'Taux paiement (%)'];
  return toCsv(h, (data.focusRegion || []).map((r) => [r.label, r.total, r.montant, r.distribuees, r.tx_succes, r.montant_distribue, r.montant_non_distribue, r.montant_paye, r.tx_recouv, r.tx_paiement]));
}

/* ── Envoi email ── */
function buildReportTransporter() {
  const host = process.env.REPORT_SMTP_HOST; const user = process.env.REPORT_SMTP_USER; const pass = process.env.REPORT_SMTP_PASSWORD;
  if (!host || !user) { const emailService = require('./email.service'); return emailService.transporter || (typeof emailService.getTransporter === 'function' ? emailService.getTransporter() : null); }
  return nodemailer.createTransport({ host, port: parseInt(process.env.REPORT_SMTP_PORT || '587', 10), secure: String(process.env.REPORT_SMTP_SECURE || 'false').toLowerCase() === 'true', auth: { user, pass } });
}
async function sendInvoiceReportEmail({ to, cc, final = false } = {}) {
  const recipients = to || process.env.SOCADEL_INVOICE_REPORT_EMAIL_TO || process.env.SOCADEL_REPORT_EMAIL_TO || process.env.REPORT_EMAIL_TO || 'patrick.tondjou@camlight.cm';
  const data = await buildReportData({ final });
  try { const saved = await saveSnapshot(data, { final }); logger.info(`[SOCADEL-INVOICE] Archivage : ${JSON.stringify(saved)}`); }
  catch (err) { logger.error(`[SOCADEL-INVOICE] Archivage ÉCHEC: ${err.message}`); }
  const html = buildReportHtml(data);
  const csvNonDist = buildNonDistribueesCsv(data);
  const csvCcom = buildCcomCsv(data);
  const day = ymd(data.today);
  logger.info(`[SOCADEL-INVOICE] HTML=${html.length} o`);
  try { fs.writeFileSync('/tmp/socadel-invoice-report-full.html', html, 'utf8'); } catch (err) { logger.warn(`[SOCADEL-INVOICE] écriture /tmp: ${err.message}`); }
  const g = data.global;
  const subject = final
    ? `#008 Socadel — RAPPORT FINAL TOP MANAGEMENT · Clôture cycle ${data.cycle}/${data.annee} — Distribution des factures WhatsApp — ${day}`
    : `#008 Socadel — Rapport Top Management · Distribution des factures WhatsApp — Cycle ${data.cycle}/${data.annee} — ${day}`;
  const text =
    `${final ? 'RAPPORT FINAL TOP MANAGEMENT — clôture du cycle' : 'Rapport Top Management — Distribution des factures WhatsApp — cycle'} ${data.cycle}/${data.annee} — ${day}\n` +
    `Contacts validés : ${g.valides} (${g.tx_valide} % de couverture)\n` +
    `Factures générées : ${g.total} — Montant global : ${g.montant}\n` +
    `Factures distribuées : ${g.distribuees} — Taux de distribution (montant) : ${g.tx_succes} % (objectif ${TARGET_SUCCESS} %) — Montant distribué : ${g.montant_distribue}\n` +
    `Factures NON distribuées : ${g.non_distribuees} — Montant NON distribué : ${g.montant_non_distribue} (${g.tx_montant_non_distribue} % du global)\n` +
    `Factures payées : ${g.payees} — Taux de paiement : ${g.tx_paiement} % — Montant payé : ${g.montant_paye} — Recouvrement : ${g.tx_recouv} % sur distribué / ${g.tx_recouv_global} % sur global (objectif ${TARGET_RECOUV} %)\n` +
    `\n--\nPatrick Tondjou Dontegho\nAssistant Analyse des données\nSDFACT - Reporting et qualité de la facturation\npatrick.tondjou@camlight.cm | +237 690 06 27 37\n`;
  const transporter = buildReportTransporter();
  if (!transporter) throw new Error('Aucun transporter SMTP disponible pour le rapport');
  const from = process.env.REPORT_EMAIL_FROM || process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
  if (typeof transporter.verify === 'function') { try { await withTimeout(transporter.verify(), 15000, 'smtp.verify'); } catch (err) { logger.warn(`[SOCADEL-INVOICE] SMTP verify: ${err.message}`); } }
  const info = await withTimeout(transporter.sendMail({ from, to: recipients, cc: cc || process.env.SOCADEL_INVOICE_REPORT_EMAIL_CC || process.env.SOCADEL_REPORT_EMAIL_CC || undefined, subject, html, text, attachments: [
    { filename: `socadel-non-distribuees-${day}.csv`, content: Buffer.from(csvNonDist, 'utf8'), contentType: 'text/csv; charset=utf-8' },
    { filename: `socadel-ccom-region-${day}.csv`, content: Buffer.from(csvCcom, 'utf8'), contentType: 'text/csv; charset=utf-8' },
  ] }), 120000, 'sendMail');
  logger.info(`[SOCADEL-INVOICE] Email OK id=${info.messageId}`);
  return { success: true, final, to: recipients, date: day, period: data.period, messageId: info.messageId };
}

module.exports = { buildReportData, buildReportHtml, buildNonDistribueesCsv, buildCcomCsv, sendInvoiceReportEmail, saveSnapshot, loadHistory, backfillHistory, cycleForDate, cycleBounds, kpiValues, enrich, TARGET_SUCCESS, TARGET_RECOUV };
