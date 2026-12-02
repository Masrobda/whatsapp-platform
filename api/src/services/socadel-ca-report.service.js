// api/src/services/socadel-ca-report.service.js
// Rapport décisionnel « Direction commerciale » (PCA, DG, DCO, DORE, Directeurs régionaux, Délégués commerciaux)
// Distribution des factures par WhatsApp, objectif de 80 % du CA distribué, non-distribuées & actions, paiement, évolutions.
'use strict';

const fs = require('fs');
const nodemailer = require('nodemailer');
const { query } = require('../config/database');
const logger = require('../utils/logger');

const QUERY_TIMEOUT_MS = parseInt(process.env.SOCADEL_CA_QUERY_TIMEOUT_MS || '90000', 10);
const TARGET = parseFloat(process.env.SOCADEL_CA_TARGET || '80'); // objectif : % du CA généré distribué par WhatsApp
const FOCUS_CATEGORY = (process.env.SOCADEL_CA_FOCUS_CATEGORY || 'CCOM').toUpperCase();
const CAT_ORDER = ['BT', 'CCOM', 'GC', 'MT']; // ordre d'affichage ; les autres catégories suivent par montant
const HISTORY_MONTHS = parseInt(process.env.SOCADEL_CA_HISTORY_MONTHS || '6', 10);
const TOP_AGENCES = parseInt(process.env.SOCADEL_CA_TOP_AGENCES || '10', 10);

/* Distribuée = statut sent (accepté par WhatsApp), delivered ou read */
const DIST_STATUTS = ['sent', 'delivered', 'read'];
const DIST = new Set(DIST_STATUTS);

/* ───────────────────────── Helpers ───────────────────────── */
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
const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const pct = (num, den) => (!den || den <= 0 ? 0 : Math.round((Number(num) / Number(den)) * 1000) / 10);
const pad = (n) => String(n).padStart(2, '0');
function toDay(v) {
  if (v instanceof Date) return v;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(v);
}
const ymd = (v) => {
  const d = toDay(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout ${label} ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function runLimited(tasks, limit = 5) {
  const results = new Array(tasks.length);
  let idx = 0;
  const worker = async () => {
    while (true) {
      const i = idx++;
      if (i >= tasks.length) return;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
async function step(label, fn, fallback) {
  const t0 = Date.now();
  try {
    const r = await withTimeout(fn(), QUERY_TIMEOUT_MS, label);
    logger.info(`[SOCADEL-CA] ${label} OK (+${Date.now() - t0}ms)`);
    return r;
  } catch (err) {
    console.error(`[SOCADEL-CA] ${label} ÉCHEC: ${err.message}`);
    try {
      logger.error(`[SOCADEL-CA] ${label} ÉCHEC: ${err.message}`);
    } catch (_) {}
    if (fallback === undefined) throw err;
    return fallback;
  }
}
const run = async (sql, params) => (await query(sql, params)).rows;

/* ───────────────────────── Cycle de facturation ─────────────────────────
 * Le cycle c de l'année y court du 06/c/y au 05/(c+1)/y (cycle 10/2026 : 06/10/2026 → 05/11/2026).
 * Période d'historisation = annee × 100 + cycle (ex. 202610).
 */
const todayDouala = () => new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10); // UTC+1
function cycleForDate(ymdStr) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  if (d >= 6) return { annee: y, cycle: m };
  return m === 1 ? { annee: y - 1, cycle: 12 } : { annee: y, cycle: m - 1 };
}
const prevCycleOf = (k) => (k.cycle === 1 ? { annee: k.annee - 1, cycle: 12 } : { annee: k.annee, cycle: k.cycle - 1 });
const periodOf = (k) => k.annee * 100 + k.cycle;
function cycleBounds(k) {
  const start = new Date(Date.UTC(k.annee, k.cycle - 1, 6));
  const end = new Date(Date.UTC(k.annee, k.cycle, 5));
  return { start, end, length: Math.round((end - start) / 86400000) + 1 };
}
const cycleDayOf = (ymdStr, k) => Math.floor((Date.parse(ymdStr) - cycleBounds(k).start.getTime()) / 86400000) + 1;
const dmUtc = (d) => `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`;

async function resolveCycle(opts = {}) {
  const y = opts.annee || process.env.SOCADEL_INVOICE_YEAR;
  const c = opts.cycle || process.env.SOCADEL_INVOICE_CYCLE;
  if (y && c) return { annee: +y, cycle: +c };
  const exists = async (k) =>
    (await query('SELECT 1 FROM mysql_invoices_all WHERE cycle = $1 AND annee = $2 LIMIT 1', [k.cycle, k.annee])).rows.length > 0;
  const cand = cycleForDate(opts.today || todayDouala());
  if (await exists(cand)) return cand;
  if (!opts.final) {
    const prev = prevCycleOf(cand);
    if (await exists(prev)) return prev; // nouveau cycle pas encore importé
  }
  const r = await query(`SELECT annee, cycle FROM mysql_invoices_all
    WHERE annee IS NOT NULL AND cycle IS NOT NULL ORDER BY annee DESC, cycle DESC LIMIT 1`);
  if (!r.rows[0]) throw new Error('Aucune facture trouvée dans mysql_invoices_all');
  return { annee: r.rows[0].annee, cycle: r.rows[0].cycle };
}

/* ───────────────────────── SQL ─────────────────────────
 * $1 = cycle, $2 = année.
 * FULL : factures + paiements (oracle_payments.num_rec = numero_facture) ; LEAN : factures seules (plus rapide).
 */
const SELECT_BASE = `
    COALESCE(NULLIF(i.region, ''),   'Non renseigné') AS region,
    COALESCE(NULLIF(i.division, ''), 'Non renseigné') AS division,
    COALESCE(NULLIF(i.agence, ''),   'Non renseigné') AS agence,
    COALESCE(NULLIF(UPPER(TRIM(i.categorie)), ''), 'NON RENSEIGNÉ') AS categorie,
    COALESCE(i.montant, 0)::float8 AS montant,
    COALESCE(i.whatsapp_status, 'pending') AS st,
    i.whatsapp_error AS err,
    COALESCE(i.contact_ws_status = 'valid', false) AS is_valid,
    (i.whatsapp_sent_at AT TIME ZONE 'Africa/Douala')::date AS sent_day`;
const LEAN = `
WITH b AS (
  SELECT ${SELECT_BASE}
  FROM mysql_invoices_all i
  WHERE i.cycle = $1 AND i.annee = $2
)`;
const FULL = `
WITH b AS (
  SELECT ${SELECT_BASE},
    (p.num_rec IS NOT NULL AND COALESCE(p.montant_paye, 0) > 0) AS paid,
    COALESCE(p.montant_paye, 0)::float8 AS montant_paye,
    CASE WHEN p.date_paiement ~ '^[0-9]{2}/[0-9]{2}/[0-9]{2}$'
         THEN to_date(p.date_paiement, 'DD/MM/YY') END AS pay_date
  FROM mysql_invoices_all i
  LEFT JOIN oracle_payments p ON p.num_rec = i.numero_facture
  WHERE i.cycle = $1 AND i.annee = $2
)`;
const DIST_SQL = `st IN ('sent', 'delivered', 'read')`;
const args = (k) => [k.cycle, k.annee];

// Un seul parcours : cube région × catégorie × statut × contact valide × payée (quelques centaines de lignes)
const fetchCube = (k) =>
  run(
    `${FULL}
     SELECT region, categorie, st, is_valid, paid,
       COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant, COALESCE(SUM(montant_paye), 0)::float8 AS montant_paye
     FROM b GROUP BY 1, 2, 3, 4, 5`,
    args(k)
  );

// Par agence (toutes catégories)
const fetchAgences = (k) =>
  run(
    `${FULL}
     SELECT agence AS label, MIN(division) AS parent, MIN(region) AS region,
       COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant,
       COUNT(*) FILTER (WHERE is_valid)::int AS valides,
       COUNT(*) FILTER (WHERE ${DIST_SQL})::int AS dist_nb,
       COALESCE(SUM(montant) FILTER (WHERE ${DIST_SQL}), 0)::float8 AS dist_montant,
       COUNT(*) FILTER (WHERE paid)::int AS paid_nb,
       COALESCE(SUM(montant_paye), 0)::float8 AS paid_montant
     FROM b GROUP BY 1`,
    args(k)
  );

const fetchDistDaily = (k) =>
  run(
    `${LEAN}
     SELECT sent_day AS jour, COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant
     FROM b WHERE ${DIST_SQL} AND sent_day IS NOT NULL GROUP BY 1`,
    args(k)
  );
const fetchPayDaily = (k) =>
  run(
    `${FULL}
     SELECT pay_date AS jour, COUNT(*)::int AS nb, COALESCE(SUM(montant_paye), 0)::float8 AS montant
     FROM b WHERE paid AND pay_date IS NOT NULL GROUP BY 1`,
    args(k)
  );

// Causes des échecs (classification des messages whatsapp_error) et raisons des factures ignorées
const fetchCauses = (k) =>
  run(
    `${LEAN}
     SELECT CASE
       WHEN err IS NULL OR err = '' THEN 'Cause non renseignée'
       WHEN err ILIKE '%Délai minimum de 24 heures%' OR err ILIKE '%délai minimum%' OR err ILIKE '%24 heure%'
         THEN 'Délai minimum 24 h non respecté'
       WHEN err ILIKE '%Spam Rate limit%' OR err ILIKE '%rate limit%' OR err ILIKE '%rate%limit%'
         OR err ILIKE '%130429%' OR err ILIKE '%throttl%' THEN 'Limite de débit / spam'
       WHEN err ILIKE '%stop receiving marketing%' OR err ILIKE '%chosen to stop%' OR err ILIKE '%opt-out%'
         OR err ILIKE '%opted out%' OR err ILIKE '%131050%' OR err ILIKE '%block%'
         THEN 'Bloqué / désabonné (messages marketing)'
       WHEN err ILIKE '%restricted it for higher quality%' OR err ILIKE '%higher quality messaging%'
         OR err ILIKE '%Message undeliverable as Meta%' THEN 'Restriction qualité Meta'
       WHEN err ILIKE '%not a valid%' OR err ILIKE '%invalid%' OR err ILIKE '%131026%' OR err ILIKE '%not registered%'
         OR err ILIKE '%no whatsapp%' OR err ILIKE '%Parameter value is not valid%' OR err ILIKE '%131009%'
         THEN 'Numéro invalide / paramètre incorrect'
       WHEN err ILIKE '%part of an experiment%' OR err ILIKE '%experiment%' THEN 'Numéro en expérience Meta'
       WHEN err ILIKE '%Service temporarily unavailable%' OR err ILIKE '%OAuthException%#2%' OR err ILIKE '%SSL connection%'
         OR err ILIKE '%Bad Gateway%' OR err ILIKE '%502%' OR err ILIKE '%404%' OR err ILIKE '%Not Found%'
         OR err ILIKE '%timeout%' OR err ILIKE '%network%' OR err ILIKE '%econn%' OR err ILIKE '%unavailable%'
         OR err ILIKE '%Response status code does not indicate success%' THEN 'Erreur technique / réseau'
       WHEN err ILIKE '%Media upload%' OR err ILIKE '%template%' THEN 'Erreur média / modèle'
       WHEN err ILIKE '%Message undeliverable%' OR err ILIKE '%undeliverable%' THEN 'Message non délivrable'
       WHEN err ILIKE '%Something went wrong%' THEN 'Erreur indéterminée (Something went wrong)'
       ELSE 'Autre cause' END AS cause,
       COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant
     FROM b WHERE st = 'failed' GROUP BY 1 ORDER BY nb DESC`,
    args(k)
  );
const fetchSkipped = (k) =>
  run(
    `${LEAN}
     SELECT CASE WHEN err IS NULL OR err = '' THEN 'Cause non renseignée' ELSE LEFT(err, 90) END AS raison,
       COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant
     FROM b WHERE st = 'skipped' GROUP BY 1 ORDER BY nb DESC LIMIT 5`,
    args(k)
  );

/* ───────────────────────── Agrégation (JavaScript) ───────────────────────── */
// Pourquoi une facture n'est pas distribuée (situations exclusives)
const classify = (st, valid) =>
  DIST.has(st) ? 'distribuee' : st === 'failed' ? 'echec' : st === 'skipped' ? 'ignoree' : !valid ? 'sans_contact' : 'en_attente';

const blank = () => ({
  nb: 0, montant: 0, valides: 0, dist_nb: 0, dist_montant: 0, paid_nb: 0, paid_montant: 0, paid_fact: 0,
  pd_nb: 0, pd_montant: 0, pd_fact: 0, // payées parmi les distribuées
});
function addRow(o, r) {
  const dist = DIST.has(r.st);
  o.nb += r.nb;
  o.montant += r.montant;
  if (r.is_valid) o.valides += r.nb;
  if (dist) {
    o.dist_nb += r.nb;
    o.dist_montant += r.montant;
  }
  if (r.paid) {
    o.paid_nb += r.nb;
    o.paid_montant += r.montant_paye;
    o.paid_fact += r.montant;
    if (dist) {
      o.pd_nb += r.nb;
      o.pd_montant += r.montant_paye;
      o.pd_fact += r.montant;
    }
  }
}
// Ratios d'une ligne agrégée
function rates(o) {
  const x = { ...o };
  x.tx_valide = pct(o.valides, o.nb);
  x.tx_dist_nb = pct(o.dist_nb, o.nb); // taux de distribution (nombre)
  x.tx_dist_val = pct(o.dist_montant, o.montant); // taux de distribution (valeur) : à comparer à l'objectif
  x.reste = Math.max(0, (TARGET / 100) * o.montant - o.dist_montant); // à distribuer pour atteindre l'objectif
  x.tx_paiement = pct(o.paid_nb, o.nb); // factures payées / générées
  x.tx_recouv = pct(o.paid_montant, o.montant); // montant payé / montant généré
  x.nd_nb = o.nb - o.dist_nb;
  x.nd_montant = o.montant - o.dist_montant;
  return x;
}
function rollup(rows, keyFn, labelOf) {
  const m = new Map();
  for (const r of rows) {
    const key = keyFn(r);
    if (key == null) continue;
    if (!m.has(key)) m.set(key, { label: labelOf ? labelOf(key) : key, ...blank() });
    addRow(m.get(key), r);
  }
  return [...m.values()].map(rates);
}

function summarizeCube(rows) {
  const total = blank();
  const reasons = {};
  const distSt = {};
  for (const r of rows) {
    addRow(total, r);
    const k = classify(r.st, r.is_valid);
    if (k !== 'distribuee') {
      if (!reasons[k]) reasons[k] = { nb: 0, montant: 0 };
      reasons[k].nb += r.nb;
      reasons[k].montant += r.montant;
    } else {
      if (!distSt[r.st]) distSt[r.st] = { nb: 0, montant: 0 };
      distSt[r.st].nb += r.nb;
      distSt[r.st].montant += r.montant;
    }
  }
  const cats = rollup(rows, (r) => r.categorie);
  cats.sort((a, b) => {
    const ia = CAT_ORDER.indexOf(a.label);
    const ib = CAT_ORDER.indexOf(b.label);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    return b.montant - a.montant;
  });
  return { total: rates(total), reasons, distSt, cats };
}

// Cumul par jour de cycle (1..longueur) ; les dates hors cycle sont rattachées au premier / dernier jour
function cumulative(rows, k) {
  const { start, length } = cycleBounds(k);
  const nb = new Array(length).fill(0);
  const montant = new Array(length).fill(0);
  for (const r of rows || []) {
    const idx = Math.min(length, Math.max(1, Math.floor((Date.parse(ymd(r.jour)) - start.getTime()) / 86400000) + 1));
    nb[idx - 1] += Number(r.nb || 0);
    montant[idx - 1] += Number(r.montant || 0);
  }
  for (let i = 1; i < length; i += 1) {
    nb[i] += nb[i - 1];
    montant[i] += montant[i - 1];
  }
  return { nb, montant, length };
}

/* ───────────────────────── Historique mensuel (table légère) ─────────────────────────
 * Une ligne par cycle. Les cycles clos sont calculés une seule fois (source 'auto') ou photographiés
 * à la clôture du 5 à 17 h (source 'final'), puis relus depuis cette table : aucun parcours de
 * l'historique complet de mysql_invoices_all à chaque rapport.
 */
let _ready = null;
function ensureHistoryTable() {
  if (!_ready) {
    _ready = query(`CREATE TABLE IF NOT EXISTS socadel_dc_history (
      period        integer     PRIMARY KEY,
      annee         integer     NOT NULL,
      cycle         integer     NOT NULL,
      cycle_day     integer     NOT NULL,
      snapshot_date date        NOT NULL,
      source        text        NOT NULL,
      taken_at      timestamptz NOT NULL DEFAULT now(),
      kpis          jsonb       NOT NULL
    )`).catch((err) => {
      _ready = null;
      throw err;
    });
  }
  return _ready;
}
// Résumé compact stocké en base (comptes et montants ; les taux sont recalculés à la lecture)
const toStored = (sum) => ({
  total: sum.total ? pickBlank(sum.total) : null,
  reasons: sum.reasons,
  cats: sum.cats.map(pickBlank),
});
function pickBlank(o) {
  const out = { label: o.label };
  for (const k of Object.keys(blank())) out[k] = o[k];
  return out;
}
const fromStored = (s) => ({ total: rates(s.total), reasons: s.reasons || {}, cats: (s.cats || []).map(rates) });

async function loadHistory(p) {
  await ensureHistoryTable();
  const ks = [];
  let k = p;
  for (let i = 0; i < HISTORY_MONTHS; i += 1) {
    k = prevCycleOf(k);
    ks.push(k);
  }
  const rows = await run(`SELECT period, kpis FROM socadel_dc_history WHERE period = ANY($1::int[])`, [ks.map(periodOf)]);
  const have = new Map(rows.map((r) => [r.period, r.kpis]));
  for (const c of ks) {
    if (have.has(periodOf(c))) continue;
    const stored = toStored(summarizeCube(await fetchCube(c))); // première lecture après clôture : calcul puis archivage
    await query(
      `INSERT INTO socadel_dc_history (period, annee, cycle, cycle_day, snapshot_date, source, kpis)
       VALUES ($1, $2, $3, $4, $5, 'auto', $6::jsonb) ON CONFLICT (period) DO NOTHING`,
      [periodOf(c), c.annee, c.cycle, cycleBounds(c).length, cycleBounds(c).end.toISOString().slice(0, 10), JSON.stringify(stored)]
    );
    have.set(periodOf(c), stored);
  }
  return ks
    .map((c) => ({ period: periodOf(c), sum: have.get(periodOf(c)) && have.get(periodOf(c)).total ? fromStored(have.get(periodOf(c))) : null }))
    .filter((h) => h.sum && h.sum.total.nb > 0)
    .reverse(); // du plus ancien au plus récent
}

/** Photo de clôture (rapport final du 5 à 17 h) : écrase l'éventuel calcul automatique */
async function saveSnapshot(data) {
  await ensureHistoryTable();
  await query(
    `INSERT INTO socadel_dc_history (period, annee, cycle, cycle_day, snapshot_date, source, kpis)
     VALUES ($1, $2, $3, $4, $5, 'final', $6::jsonb)
     ON CONFLICT (period) DO UPDATE SET cycle_day = EXCLUDED.cycle_day, snapshot_date = EXCLUDED.snapshot_date,
       source = 'final', taken_at = now(), kpis = EXCLUDED.kpis`,
    [data.period, data.annee, data.cycle, data.cycleDay, todayDouala(), JSON.stringify(toStored(data.sum))]
  );
  return { saved: true, period: data.period };
}

/* ───────────────────────── Assemblage ───────────────────────── */
async function buildCaReportData(opts = {}) {
  const t0 = Date.now();
  const today = todayDouala();
  const p = await resolveCycle({ ...opts, today });
  const prev = prevCycleOf(p);
  const bounds = cycleBounds(p);
  const cycleDay = cycleDayOf(today, p);
  logger.info(`[SOCADEL-CA] cycle ${p.cycle}/${p.annee} (J${cycleDay}/${bounds.length})…`);

  const tasks = [
    () => step('cube du cycle', () => fetchCube(p)),
    () => step('agences', () => fetchAgences(p), []),
    () => step('distribution journalière', () => fetchDistDaily(p), []),
    () => step('paiements journaliers', () => fetchPayDaily(p), []),
    () => step('causes d’échec', () => fetchCauses(p), []),
    () => step('raisons ignorées', () => fetchSkipped(p), []),
    () => step('cube M-1', () => fetchCube(prev), []),
    () => step('distribution journalière M-1', () => fetchDistDaily(prev), []),
    () => step('paiements journaliers M-1', () => fetchPayDaily(prev), []),
    () => step('historique', () => loadHistory(p), []),
  ];
  const [cube, agRows, distDaily, payDaily, causes, skipped, prevCube, prevDist, prevPay, history] = await runLimited(tasks, 5);

  const sum = summarizeCube(cube);
  const prevSum = summarizeCube(prevCube);
  const T = sum.total;
  const PT = prevSum.total;

  // Séries cumulées en % : cycle en cours (jusqu'à aujourd'hui) et M-1 (cycle complet)
  const cd = cumulative(distDaily, p);
  const cp = cumulative(payDaily, p);
  const pd = cumulative(prevDist, prev);
  const pp = cumulative(prevPay, prev);
  const dayIdx = Math.min(Math.max(cycleDay, 1), bounds.length);
  const pi = (i, arr) => Math.min(i, arr.length - 1);
  const series = Array.from({ length: bounds.length }, (_, i) => {
    const live = i + 1 <= dayIdx;
    return {
      day: i + 1,
      cur_dist: live ? pct(cd.montant[i], T.montant) : null,
      cur_pay: live ? pct(cp.nb[i], T.nb) : null,
      cur_rec: live ? pct(cp.montant[i], T.montant) : null,
      prev_dist: PT.montant > 0 ? pct(pd.montant[pi(i, pd.montant)], PT.montant) : null,
      prev_pay: PT.nb > 0 ? pct(pp.nb[pi(i, pp.nb)], PT.nb) : null,
      prev_rec: PT.montant > 0 ? pct(pp.montant[pi(i, pp.montant)], PT.montant) : null,
    };
  });
  const atDay = series[dayIdx - 1];
  const prevAtDay = { dist: atDay.prev_dist, pay: atDay.prev_pay, rec: atDay.prev_rec };

  const regions = rollup(cube, (r) => r.region).sort((a, b) => b.reste - a.reste);
  const focusRows = cube.filter((r) => r.categorie === FOCUS_CATEGORY);
  const focusRegions = rollup(focusRows, (r) => r.region).sort((a, b) => b.reste - a.reste);
  const agences = agRows.map(rates).filter((r) => r.nb > 0).sort((a, b) => b.reste - a.reste);

  const data = {
    generatedAt: new Date().toISOString(),
    today,
    cycle: p.cycle,
    annee: p.annee,
    period: periodOf(p),
    cycleStart: bounds.start,
    cycleEnd: bounds.end,
    cycleLength: bounds.length,
    cycleDay,
    isFinal: !!opts.final,
    sum,
    prevSum,
    prevAtDay,
    series,
    causes,
    skipped,
    regions,
    focusRegions,
    agences,
    history: history || [],
  };
  logger.info(`[SOCADEL-CA] données prêtes en ${Date.now() - t0}ms`);
  return data;
}

/* ───────────────────────── Analyse ───────────────────────── */
const REASONS = {
  en_attente: { label: 'En attente d’envoi (contact valide, pas encore parti)', action: 'Lancer / relancer l’envoi des factures en file d’attente', color: 'amber' },
  echec: { label: 'Échec de distribution', action: 'Corriger la cause (détail ci-dessous) puis renvoyer', color: 'red' },
  ignoree: { label: 'Ignorées (non envoyées volontairement)', action: 'Revoir la règle d’exclusion ; renvoyer si la facture est éligible', color: 'grey' },
  sans_contact: { label: 'Sans contact WhatsApp valide', action: 'Collecter le numéro WhatsApp (agence, relevé) ou utiliser SMS / e-mail / agent', color: 'dark' },
};
const CAUSE_ACTIONS = {
  'Délai minimum 24 h non respecté': 'Programmer le renvoi après le délai de 24 h',
  'Limite de débit / spam': 'Étaler les envois (cadence) puis renvoyer',
  'Bloqué / désabonné (messages marketing)': 'Basculer vers SMS, e-mail ou agent',
  'Restriction qualité Meta': 'Revoir le modèle de message avec Meta, puis renvoyer',
  'Numéro invalide / paramètre incorrect': 'Corriger ou collecter le numéro WhatsApp',
  'Numéro en expérience Meta': 'Renvoyer plus tard (restriction temporaire Meta)',
  'Erreur technique / réseau': 'Renvoi automatique ; alerter l’équipe technique si persistant',
  'Erreur média / modèle': 'Vérifier le lien PDF / le modèle, puis renvoyer',
  'Message non délivrable': 'Vérifier le numéro, puis renvoyer ou changer de canal',
  'Erreur indéterminée (Something went wrong)': 'Renvoyer ; analyser si l’erreur persiste',
  'Cause non renseignée': 'Analyser les journaux d’envoi',
  'Autre cause': 'Analyser le message d’erreur',
};

function buildInsights(data) {
  const { sum, regions, focusRegions, agences, prevAtDay } = data;
  const T = sum.total;
  const ok = T.tx_dist_val >= TARGET;
  const gapPts = TARGET - T.tx_dist_val;
  const reste = T.reste;
  const rs = (k) => sum.reasons[k] || { nb: 0, montant: 0 };
  const dPt = (cur, prev) => (prev == null ? '' : ` (${cur - prev >= 0 ? '+' : '−'}${fmtDec(Math.abs(cur - prev))} pt vs M-1 au même jour)`);
  const facts = [];
  const alerts = [];
  const recos = [];

  facts.push(`<b>${fmtPct(T.tx_dist_val)}</b> du CA généré est distribué par WhatsApp (${money(T.dist_montant)} sur ${money(T.montant)}) pour un objectif de ${fmt(TARGET)} %${dPt(T.tx_dist_val, prevAtDay.dist)}.`);
  facts.push(`<b>${fmt(T.nb)}</b> factures générées, dont <b>${fmt(T.dist_nb)}</b> distribuées (${fmtPct(T.tx_dist_nb)}) ; contacts WhatsApp validés : <b>${fmtPct(T.tx_valide)}</b>.`);
  facts.push(`<b>${fmt(T.paid_nb)}</b> factures payées (${fmtPct(T.tx_paiement)}) pour <b>${money(T.paid_montant)}</b> : taux de recouvrement <b>${fmtPct(T.tx_recouv)}</b>${dPt(T.tx_recouv, prevAtDay.rec)}.`);
  const pdRate = pct(T.pd_nb, T.dist_nb);
  const pnRate = pct(T.paid_nb - T.pd_nb, T.nb - T.dist_nb);
  if (T.dist_nb > 0 && T.nb - T.dist_nb > 0)
    facts.push(`Les factures distribuées sont payées à <b>${fmtPct(pdRate)}</b> contre ${fmtPct(pnRate)} pour les non distribuées.`);

  alerts.push(ok
    ? `Objectif atteint : ${money(T.dist_montant - (TARGET / 100) * T.montant)} au-delà des ${fmt(TARGET)} % du CA.`
    : `Il manque <b>${fmtDec(gapPts)} pts</b> soit <b>${money(reste)}</b> à distribuer pour atteindre ${fmt(TARGET)} % du CA.`);
  const ranked = Object.keys(REASONS).map((k) => ({ k, ...rs(k) })).filter((r) => r.nb > 0).sort((a, b) => b.montant - a.montant);
  if (ranked.length) {
    const top = ranked[0];
    alerts.push(`Principale cause de non-distribution : <b>${esc(REASONS[top.k].label.toLowerCase())}</b> — ${fmt(top.nb)} factures, ${money(top.montant)} (${fmtPct(pct(top.montant, T.montant))} du CA).`);
  }
  const catsSous = sum.cats.filter((c) => c.tx_dist_val < TARGET);
  if (catsSous.length) alerts.push(`Catégories sous l’objectif : ${catsSous.map((c) => `<b>${esc(c.label)}</b> ${fmtPct(c.tx_dist_val)}`).join(', ')}.`);
  const fr = sum.cats.find((c) => c.label === FOCUS_CATEGORY);
  if (fr && fr.tx_dist_val < TARGET && focusRegions.length)
    alerts.push(`<b>${esc(FOCUS_CATEGORY)}</b> : ${fmtPct(fr.tx_dist_val)} distribué ; régions les plus en retard : ${focusRegions.slice(0, 3).map((r) => `${esc(r.label)} (${money(r.reste)})`).join(', ')}.`);
  const sous = regions.filter((r) => r.tx_dist_val < TARGET);
  if (sous.length) alerts.push(`<b>${fmt(sous.length)}</b> région(s) sur ${fmt(regions.length)} sous l’objectif ; plus fort enjeu : <b>${esc(regions[0].label)}</b> (${money(regions[0].reste)} à distribuer).`);

  if (!ok) {
    const recup = rs('en_attente').montant + rs('echec').montant;
    if (rs('en_attente').nb > 0) recos.push(`Lancer l’envoi des <b>${fmt(rs('en_attente').nb)}</b> factures en attente (${money(rs('en_attente').montant)}) : levier immédiat.`);
    if (rs('echec').nb > 0) {
      const c0 = data.causes[0];
      recos.push(`Traiter les <b>${fmt(rs('echec').nb)}</b> échecs (${money(rs('echec').montant)})${c0 ? ` — cause n°1 : ${esc(c0.cause.toLowerCase())} → ${esc(CAUSE_ACTIONS[c0.cause] || 'analyser')}` : ''}.`);
    }
    if (rs('sans_contact').nb > 0) recos.push(`Collecter les numéros WhatsApp des <b>${fmt(rs('sans_contact').nb)}</b> factures sans contact valide (${money(rs('sans_contact').montant)}), ou basculer vers SMS / e-mail / agent.`);
    recos.push(recup >= reste
      ? `Les leviers « en attente » et « échecs » (${money(recup)}) suffisent à combler l’écart de ${money(reste)} sans nouveau numéro.`
      : `Les leviers « en attente » et « échecs » (${money(recup)}) ne suffisent pas pour combler ${money(reste)} : la collecte de numéros est indispensable.`);
    if (regions.length) recos.push(`Mobiliser en priorité ${regions.slice(0, 3).map((r) => esc(r.label)).join(', ')} (${money(regions.slice(0, 3).reduce((a, r) => a + r.reste, 0))} à distribuer) et suivre chaque semaine les ${TOP_AGENCES} agences à plus fort enjeu.`);
  } else {
    recos.push('Maintenir le rythme de distribution et concentrer l’effort sur le recouvrement des factures distribuées.');
  }
  if (T.tx_recouv < 50) recos.push('Intensifier la relance de paiement sur les factures distribuées, en commençant par les plus gros montants.');
  return { facts, alerts: alerts.slice(0, 5), recos: recos.slice(0, 6) };
}

/* ───────────────────────── Rendu HTML ───────────────────────── */
const FONT = "'Segoe UI',Helvetica,Arial,sans-serif";
const C = {
  page: '#f1f6f3', dark: '#075e54', mid: '#128c7e', green: '#25d366', light: '#a8e6c3',
  soft: '#e7f7ee', softer: '#f6fbf8', border: '#d8e8de', text: '#1f2d27', muted: '#66786f',
  track: '#e3ece7', amber: '#d97706', amberSoft: '#fff6e5', red: '#c0392b', redSoft: '#fdecea', grey: '#9aa8a2',
};

function compactStyles(html) {
  const counts = new Map();
  html.replace(/ style="([^"]+)"/g, (m, st) => counts.set(st, (counts.get(st) || 0) + 1) && m);
  const map = new Map();
  let css = '';
  let i = 0;
  for (const [st, c] of counts) {
    if (c >= 3 && st.length > 22) {
      const cl = `s${(i++).toString(36)}`;
      map.set(st, cl);
      css += `.${cl}{${st}}`;
    }
  }
  const out = html.replace(/ style="([^"]+)"/g, (m, st) => (map.has(st) ? ` class="${map.get(st)}"` : m));
  return out.replace('</title>', `</title><style>${css}</style>`);
}

function buildCaReportHtml(data) {
  const { sum, history, series, causes, skipped } = data;
  const T = sum.total;
  const ins = buildInsights(data);
  const ok = T.tx_dist_val >= TARGET;
  const cible = (TARGET / 100) * T.montant;
  const rs = (k) => sum.reasons[k] || { nb: 0, montant: 0 };

  const dateLabelRaw = toDay(data.today).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const dateLabel = dateLabelRaw.charAt(0).toUpperCase() + dateLabelRaw.slice(1);
  const generatedLabel = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Douala' });
  const cycleLabel = `Cycle ${data.cycle}/${data.annee} · du ${dmUtc(data.cycleStart)} au ${dmUtc(data.cycleEnd)} · J${data.cycleDay}/${data.cycleLength}`;

  const cell = (o = {}) =>
    `padding:6px;font-size:${o.size || 11}px;text-align:${o.align || 'left'};` +
    `${o.bold ? 'font-weight:700;' : ''}${o.color ? `color:${o.color};` : ''}${o.bg ? `background:${o.bg};` : ''}`;
  const td = (v, o = {}) => `<td style="${cell(o)}">${v}</td>`;
  const headCell = (a) => `padding:8px 6px;background:${C.dark};color:#ffffff;font-size:10px;font-weight:600;text-align:${a};`;
  const tblStyle = `border-collapse:collapse;border:1px solid ${C.border};font-family:${FONT};color:${C.text};`;
  const zebra = (i) => (i % 2 ? C.softer : '#ffffff');
  const rateColor = (r) => (r >= TARGET ? C.green : r >= TARGET - 15 ? C.amber : C.red);
  const tbl = (heads, body, foot = '') =>
    `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="${tblStyle}">
      <thead><tr>${heads.map(([h, a]) => `<th style="${headCell(a)}">${h}</th>`).join('')}</tr></thead>
      <tbody>${body}${foot}</tbody></table></td></tr>`;

  function progressBar(rate, color, h = 6) {
    const w = Math.round(Math.min(100, Math.max(0, Number(rate) || 0)));
    const left = w > 0 ? `<td width="${w}%" bgcolor="${color}" height="${h}" style="font-size:0;line-height:0;">&nbsp;</td>` : '';
    const right = w < 100 ? `<td width="${100 - w}%" bgcolor="${C.track}" height="${h}" style="font-size:0;line-height:0;">&nbsp;</td>` : '';
    return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:4px;"><tr>${left}${right}</tr></table>`;
  }
  // Barre avec repère noir à la hauteur de l'objectif
  const targetBar = (rate, color, h = 14, mt = 8) => {
    const r = Math.min(100, Math.max(0, Number(rate) || 0));
    const seg = [];
    const push = (w, col) => {
      if (w > 0.05) seg.push(`<td width="${w.toFixed(1)}%" bgcolor="${col}" height="${h}" style="font-size:0;line-height:0;">&nbsp;</td>`);
    };
    if (r < TARGET) {
      push(r, color); push(TARGET - r, C.track); push(0.8, C.dark); push(100 - TARGET - 0.8, C.track);
    } else {
      push(TARGET, color); push(0.8, C.dark); push(Math.max(0, r - TARGET - 0.8), color); push(100 - Math.max(r, TARGET + 0.8), C.track);
    }
    return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:${mt}px;"><tr>${seg.join('')}</tr></table>`;
  };
  function sectionTitle(title, subtitle) {
    return `<tr><td style="padding:26px 28px 10px 28px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
        <td width="4" bgcolor="${C.green}" style="background:${C.green};">&nbsp;</td>
        <td style="padding-left:12px;font-family:${FONT};">
          <div style="font-size:15px;font-weight:700;color:${C.dark};">${esc(title)}</div>
          ${subtitle ? `<div style="font-size:11px;color:${C.muted};margin-top:2px;">${esc(subtitle)}</div>` : ''}
        </td></tr></table></td></tr>`;
  }
  let n = 0;
  const S = (t, s) => sectionTitle(`${++n}. ${t}`, s);

  // Variation en points vs M-1 au même jour de cycle
  const varPt = (cur, prev) => {
    if (prev == null) return `<span style="color:${C.grey};">vs M-1 : n.d.</span>`;
    const d = cur - prev;
    const flat = Math.abs(d) < 0.05;
    const col = flat ? C.grey : d > 0 ? C.mid : C.red;
    return `<span style="color:${col};font-weight:700;">${flat ? '→' : d > 0 ? '▲' : '▼'} ${d >= 0 ? '+' : '−'}${fmtDec(Math.abs(d))} pt</span>&nbsp;<span style="color:${C.muted};">vs M-1 (même jour)</span>`;
  };

  /* ── En-tête : objectif de distribution et recouvrement ── */
  const cardObjectif = `<td width="58%" valign="top" style="padding:0 6px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.soft};border:1px solid ${C.border};border-top:3px solid ${ok ? C.green : C.amber};"><tr><td style="padding:18px 20px;font-family:${FONT};">
      <div style="font-size:12px;font-weight:600;color:${C.mid};">Distribution WhatsApp en valeur · objectif ${fmt(TARGET)} % du CA généré</div>
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:6px;"><tr>
        <td valign="bottom"><div style="font-size:36px;font-weight:700;color:${C.dark};white-space:nowrap;">${fmtPct(T.tx_dist_val)}</div>
          <div style="font-size:11px;color:${C.muted};margin-top:2px;">${money(T.dist_montant)} distribués sur ${money(T.montant)} générés</div></td>
        <td valign="bottom" align="right"><div style="font-size:13px;font-weight:700;color:${ok ? C.mid : C.amber};">${ok ? '✔ Objectif atteint' : `Il manque ${fmtDec(TARGET - T.tx_dist_val)} pts`}</div>
          <div style="font-size:11px;color:${C.muted};">${ok ? `${money(T.dist_montant - cible)} au-delà de l’objectif` : `soit ${money(T.reste)} à distribuer`}</div>
          <div style="font-size:11px;margin-top:4px;">${varPt(T.tx_dist_val, data.prevAtDay.dist)}</div></td>
      </tr></table>
      ${targetBar(T.tx_dist_val, ok ? C.green : C.amber, 16)}
      <div style="font-size:9.5px;color:${C.muted};margin-top:3px;">Repère noir = objectif ${fmt(TARGET)} % · cible ${money(cible)} · « distribuée » = statut sent, délivré ou lu</div>
    </td></tr></table></td>`;
  const cardRecouv = `<td width="42%" valign="top" style="padding:0 6px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.soft};border:1px solid ${C.border};border-top:3px solid ${C.mid};"><tr><td style="padding:18px 20px;font-family:${FONT};">
      <div style="font-size:12px;font-weight:600;color:${C.mid};">Paiement des factures générées</div>
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:6px;"><tr>
        <td valign="bottom"><div style="font-size:36px;font-weight:700;color:${C.dark};white-space:nowrap;">${fmtPct(T.tx_recouv)}</div>
          <div style="font-size:11px;color:${C.muted};margin-top:2px;">taux de recouvrement · ${money(T.paid_montant)} encaissés</div></td>
        <td valign="bottom" align="right"><div style="font-size:11px;">${varPt(T.tx_recouv, data.prevAtDay.rec)}</div></td>
      </tr></table>
      ${progressBar(T.tx_recouv, C.mid, 16)}
      <div style="font-size:11px;color:${C.text};margin-top:6px;">Taux de paiement : <b>${fmtPct(T.tx_paiement)}</b> (${fmt(T.paid_nb)} factures payées sur ${fmt(T.nb)}) · ${varPt(T.tx_paiement, data.prevAtDay.pay)}</div>
    </td></tr></table></td>`;

  /* ── Tableau de bord : 6 indicateurs ── */
  const kpi = (label, value, sub, rate, color) => `<td width="33%" valign="top" style="padding:6px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border:1px solid ${C.border};border-top:3px solid ${color};"><tr><td style="padding:12px 14px;font-family:${FONT};">
      <div style="font-size:11px;color:${C.muted};">${label}</div>
      <div style="font-size:22px;font-weight:700;color:${C.dark};margin-top:4px;">${value}</div>
      <div style="font-size:10.5px;color:${C.muted};margin-top:2px;min-height:26px;">${sub}</div>
      ${rate != null ? progressBar(rate, color, 6) : ''}
    </td></tr></table></td>`;
  const ds = sum.distSt;
  const dsTxt = ['read', 'delivered', 'sent']
    .filter((k) => ds[k])
    .map((k) => `${fmt(ds[k].nb)} ${{ read: 'lues', delivered: 'délivrées', sent: 'envoyées' }[k]}`)
    .join(' · ');
  const nd = T.nb - T.dist_nb;
  const kpis = [
    kpi('Contacts WhatsApp validés', fmt(T.valides), `Taux de validation : <b>${fmtPct(T.tx_valide)}</b> des factures générées`, T.tx_valide, C.mid),
    kpi('Factures générées', fmt(T.nb), `Montant : <b>${money(T.montant)}</b>`, null, C.dark),
    kpi('Factures distribuées', fmt(T.dist_nb), `Taux : <b>${fmtPct(T.tx_dist_nb)}</b> · ${dsTxt || '—'}`, T.tx_dist_nb, C.green),
    kpi('Montant distribué', money(T.dist_montant), `<b>${fmtPct(T.tx_dist_val)}</b> du montant généré · ${ok ? 'objectif atteint' : `${fmtDec(TARGET - T.tx_dist_val)} pt sous l’objectif`}`, T.tx_dist_val, ok ? C.green : C.amber),
    kpi('Factures non distribuées', fmt(nd), `Montant : <b>${money(T.montant - T.dist_montant)}</b> (${fmtPct(pct(T.montant - T.dist_montant, T.montant))} du CA)`, pct(nd, T.nb), C.red),
    kpi('Factures payées', fmt(T.paid_nb), `Montant payé : <b>${money(T.paid_montant)}</b> · taux de paiement <b>${fmtPct(T.tx_paiement)}</b>`, T.tx_paiement, C.dark),
  ];
  const kpiRows = [0, 3].map((i) => `<tr><td style="padding:0 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${kpis.slice(i, i + 3).join('')}</tr></table></td></tr>`).join('');

  const insightBox = (title, items, color) => `<td width="33%" valign="top" style="padding:0 6px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};border-top:3px solid ${color};background:#ffffff;"><tr><td style="padding:12px 14px;font-family:${FONT};font-size:11.5px;line-height:1.5;color:${C.text};">
      <div style="font-size:12.5px;font-weight:700;color:${C.dark};margin-bottom:8px;">${title}</div>
      ${items.map((t) => `<div style="margin-bottom:7px;">• ${t}</div>`).join('')}
    </td></tr></table></td>`;

  /* ── 2. Pourquoi les factures ne sont pas distribuées ── */
  function reasonsBlock() {
    const colors = { amber: C.amber, red: C.red, grey: C.grey, dark: C.dark };
    const order = ['en_attente', 'echec', 'ignoree', 'sans_contact'];
    const body = order
      .map((k, i) => {
        const r = rs(k);
        const bg = zebra(i);
        return `<tr>${td(esc(REASONS[k].label), { bg, bold: true })}
          <td style="${cell({ bg })}" width="18%">${progressBar(pct(r.montant, T.montant), colors[REASONS[k].color], 8)}</td>
          ${td(fmt(r.nb), { align: 'right', bg })}${td(money(r.montant), { align: 'right', bg, bold: true, color: C.dark })}
          ${td(fmtPct(pct(r.montant, T.montant)), { align: 'right', bg })}${td(esc(REASONS[k].action), { bg, color: C.muted, size: 10 })}</tr>`;
      })
      .join('');
    const ndNb = nd;
    const ndMt = T.montant - T.dist_montant;
    const foot = `<tr>${td('Total non distribuées', { bold: true, bg: C.soft, color: C.dark })}${td('', { bg: C.soft })}${td(fmt(ndNb), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td(money(ndMt), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td(fmtPct(pct(ndMt, T.montant)), { align: 'right', bold: true, bg: C.soft, color: C.dark })}${td('', { bg: C.soft })}</tr>`;
    let html = tbl([['Raison', 'left'], ['', 'left'], ['Factures', 'right'], ['Montant', 'right'], ['% du CA généré', 'right'], ['Action à entreprendre', 'left']], body, foot);

    const recup = rs('en_attente').montant + rs('echec').montant;
    const verdict = ok
      ? 'Objectif atteint : les non-distribuées restantes sont à traiter pour consolider le résultat.'
      : recup >= T.reste
        ? `Lecture : les leviers « en attente » et « échecs » (${money(recup)}) suffisent à combler l’écart de ${money(T.reste)} sans nouveau numéro.`
        : `Lecture : les leviers « en attente » et « échecs » (${money(recup)}) ne suffisent pas pour combler ${money(T.reste)} ; la collecte des numéros manquants (${money(rs('sans_contact').montant)}) est indispensable.`;
    html += `<tr><td style="padding:8px 28px 0 28px;font-family:${FONT};font-size:11.5px;color:${C.text};"><b>${esc(verdict)}</b></td></tr>`;

    if (causes && causes.length) {
      const tot = causes.reduce((a, c) => a + c.nb, 0) || 1;
      const b = causes
        .slice(0, 6)
        .map((c, i) => `<tr>${td(esc(c.cause), { bg: zebra(i), bold: true })}${td(fmt(c.nb), { align: 'right', bg: zebra(i) })}${td(money(c.montant), { align: 'right', bg: zebra(i), bold: true, color: C.dark })}${td(fmtPct(pct(c.nb, tot)), { align: 'right', bg: zebra(i) })}${td(esc(CAUSE_ACTIONS[c.cause] || 'Analyser le message d’erreur'), { bg: zebra(i), color: C.muted, size: 10 })}</tr>`)
        .join('');
      html += `<tr><td style="padding:14px 28px 0 28px;"></td></tr>` + tbl([['Causes des échecs', 'left'], ['Factures', 'right'], ['Montant', 'right'], ['% des échecs', 'right'], ['Action', 'left']], b);
    }
    if (skipped && skipped.length) {
      const b = skipped
        .map((c, i) => `<tr>${td(esc(c.raison), { bg: zebra(i), size: 10 })}${td(fmt(c.nb), { align: 'right', bg: zebra(i) })}${td(money(c.montant), { align: 'right', bg: zebra(i), bold: true, color: C.dark })}</tr>`)
        .join('');
      html += `<tr><td style="padding:14px 28px 0 28px;"></td></tr>` + tbl([['Raisons des factures ignorées (principales)', 'left'], ['Factures', 'right'], ['Montant', 'right']], b);
    }
    return html;
  }

  /* ── 3. Paiement : distribuées vs non distribuées ── */
  function paymentBlock() {
    const rows = [
      ['Distribuées (WhatsApp)', { nb: T.dist_nb, montant: T.dist_montant, paid_nb: T.pd_nb, paid_montant: T.pd_montant }],
      ['Non distribuées', { nb: nd, montant: T.montant - T.dist_montant, paid_nb: T.paid_nb - T.pd_nb, paid_montant: T.paid_montant - T.pd_montant }],
      ['Total', { nb: T.nb, montant: T.montant, paid_nb: T.paid_nb, paid_montant: T.paid_montant }],
    ];
    const body = rows
      .map(([l, r], i) => {
        const bg = i === 2 ? C.soft : zebra(i);
        const b = i === 2;
        return `<tr>${td(l, { bg, bold: true, color: b ? C.dark : C.text })}${td(fmt(r.nb), { align: 'right', bg, bold: b })}${td(fmt(r.paid_nb), { align: 'right', bg, bold: b })}
          ${td(fmtPct(pct(r.paid_nb, r.nb)), { align: 'right', bg, bold: true, color: C.dark })}${td(money(r.montant), { align: 'right', bg, bold: b })}${td(money(r.paid_montant), { align: 'right', bg, bold: b })}
          ${td(fmtPct(pct(r.paid_montant, r.montant)), { align: 'right', bg, bold: true, color: C.dark })}</tr>`;
      })
      .join('');
    return tbl([['Situation', 'left'], ['Factures', 'right'], ['Payées', 'right'], ['Taux de paiement', 'right'], ['Montant facturé', 'right'], ['Montant payé', 'right'], ['Taux de recouvrement', 'right']], body);
  }

  /* ── Tableau de performance générique (catégories, CCOM par région, régions, agences) ── */
  function perfTable(rows, labelHead, { showParent = false, limit = null, foot = true } = {}) {
    if (!rows || !rows.length) return `<tr><td style="padding:0 28px;font-family:${FONT};font-size:11.5px;color:${C.muted};">Aucune donnée sur la période.</td></tr>`;
    const shown = limit ? rows.slice(0, limit) : rows;
    const sumAll = rows.reduce((a, r) => { const o = { ...a }; for (const k of Object.keys(blank())) o[k] += r[k]; return o; }, blank());
    const tot = rates(sumAll);
    const body = shown
      .map((r, i) => {
        const bg = zebra(i);
        const okR = r.tx_dist_val >= TARGET;
        return `<tr><td style="${cell({ bg, bold: true })}">${esc(r.label)}${showParent && r.parent ? `<div style="font-size:9.5px;font-weight:400;color:${C.muted};">${esc(r.parent)}</div>` : ''}</td>
          ${td(fmt(r.nb), { align: 'right', bg })}${td(money(r.montant), { align: 'right', bg })}${td(fmtPct(r.tx_valide), { align: 'right', bg })}
          ${td(fmtPct(r.tx_dist_nb), { align: 'right', bg })}${td(money(r.dist_montant), { align: 'right', bg })}
          <td style="${cell({ align: 'right', bg })}" width="14%"><span style="font-weight:700;color:${rateColor(r.tx_dist_val)};">${fmtPct(r.tx_dist_val)}</span>${targetBar(r.tx_dist_val, rateColor(r.tx_dist_val), 6, 4)}</td>
          ${td(okR ? '✔' : money(r.reste), { align: 'right', bg, bold: !okR, color: okR ? C.mid : C.dark })}
          ${td(fmtPct(r.tx_paiement), { align: 'right', bg })}${td(fmtPct(r.tx_recouv), { align: 'right', bg })}</tr>`;
      })
      .join('');
    const f = (v, a = 'right') => td(v, { align: a, bold: true, bg: C.soft, color: C.dark });
    const footer = foot
      ? `<tr>${f('TOTAL', 'left')}${f(fmt(tot.nb))}${f(money(tot.montant))}${f(fmtPct(tot.tx_valide))}${f(fmtPct(tot.tx_dist_nb))}${f(money(tot.dist_montant))}${f(fmtPct(tot.tx_dist_val))}${f(money(rows.reduce((a, r) => a + r.reste, 0)))}${f(fmtPct(tot.tx_paiement))}${f(fmtPct(tot.tx_recouv))}</tr>`
      : '';
    return tbl(
      [[labelHead, 'left'], ['Factures', 'right'], ['Montant généré', 'right'], ['Contacts validés', 'right'], ['Distribuées (taux)', 'right'], ['Montant distribué', 'right'], [`Taux en valeur · obj. ${fmt(TARGET)} %`, 'right'], [`Reste pour ${fmt(TARGET)} %`, 'right'], ['Taux de paiement', 'right'], ['Recouvrement', 'right']],
      body,
      footer
    ) + `<tr><td style="padding:6px 28px 0 28px;font-family:${FONT};font-size:10px;color:${C.muted};">« Reste » = ${fmt(TARGET)} % × montant généré − montant distribué ; le total additionne uniquement les lignes sous l’objectif. Repère noir = objectif.</td></tr>`;
  }

  /* ── Progression dans le cycle : cycle en cours vs M-1 ── */
  function dualChart(title, curKey, prevKey, colorCur) {
    const H = 90;
    const bar = (v, col) => {
      if (v == null) return `<td valign="bottom"><table cellpadding="0" cellspacing="0"><tr><td width="7" height="1" style="font-size:0;line-height:0;">&nbsp;</td></tr></table></td>`;
      const h = Math.max(v > 0 ? 2 : 1, Math.round((Math.min(100, v) / 100) * H));
      return `<td valign="bottom"><table cellpadding="0" cellspacing="0"><tr><td width="7" height="${h}" bgcolor="${v > 0 ? col : C.track}" style="font-size:0;line-height:0;">&nbsp;</td></tr></table></td>`;
    };
    const cols = series.map((s) => `<td valign="bottom" align="center" style="padding:0 1px;"><table cellpadding="0" cellspacing="0"><tr>${bar(s[curKey], colorCur)}${bar(s[prevKey], C.grey)}</tr></table></td>`).join('');
    const labels = series.map((s) => `<td align="center" style="padding-top:4px;font-family:${FONT};font-size:8px;color:${C.muted};">${s.day}</td>`).join('');
    return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.softer};border:1px solid ${C.border};margin-bottom:10px;">
      <tr><td style="padding:10px 14px 0 14px;font-family:${FONT};font-size:11.5px;font-weight:700;color:${C.dark};">${esc(title)}</td></tr>
      <tr><td style="padding:6px 14px 4px 14px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cols}</tr><tr>${labels}</tr></table></td></tr>
      <tr><td style="padding:0 14px 10px 14px;font-family:${FONT};font-size:10.5px;color:${C.muted};">
        <span style="display:inline-block;width:10px;height:10px;background:${colorCur};vertical-align:middle;"></span>&nbsp;Cycle en cours &nbsp;&nbsp;
        <span style="display:inline-block;width:10px;height:10px;background:${C.grey};vertical-align:middle;"></span>&nbsp;Cycle M-1 &nbsp;&nbsp;· axe : jour du cycle · échelle 0–100 %
      </td></tr></table>`;
  }

  /* ── Évolution mensuelle : matrice + tendance ── */
  function monthlyBlock() {
    const cols = [
      ...history.map((h) => ({ period: h.period, s: h.sum, tag: 'clôture' })),
      { period: data.period, s: sum, tag: data.isFinal ? 'clôture' : `en cours · J${data.cycleDay}`, live: true },
    ];
    const bgOf = (c, i) => (c.live ? C.soft : zebra(i));
    const cellMS = (main, sub, c, i, color) =>
      td(`<span style="font-weight:700;${color ? `color:${color};` : ''}">${main}</span>${sub ? `<div style="font-size:9.5px;color:${C.muted};">${sub}</div>` : ''}`, { align: 'right', bg: bgOf(c, i) });
    const ROWS = [
      ['Contacts WhatsApp validés', (t) => fmt(t.valides), (t) => fmtPct(t.tx_valide)],
      ['Factures générées', (t) => fmt(t.nb), (t) => money(t.montant)],
      ['Factures distribuées', (t) => fmt(t.dist_nb), (t) => fmtPct(t.tx_dist_nb)],
      ['Montant distribué', (t) => money(t.dist_montant), (t) => `${fmtPct(t.tx_dist_val)} du CA`, (t) => rateColor(t.tx_dist_val)],
      ['Écart vs objectif de distribution', (t) => (t.tx_dist_val >= TARGET ? '✔ atteint' : `−${fmtDec(TARGET - t.tx_dist_val)} pt`), (t) => (t.tx_dist_val >= TARGET ? null : `reste ${money(t.reste)}`), (t) => rateColor(t.tx_dist_val)],
      ['Factures non distribuées', (t) => fmt(t.nd_nb), (t) => money(t.nd_montant)],
      ['Factures payées', (t) => fmt(t.paid_nb), (t) => `taux ${fmtPct(t.tx_paiement)}`],
      ['Montant payé', (t) => money(t.paid_montant), (t) => `recouvrement ${fmtPct(t.tx_recouv)}`],
    ];
    let body = ROWS
      .map(([l, main, sub, colFn], i) => `<tr>${td(esc(l), { bg: zebra(i), bold: true })}${cols.map((c) => cellMS(main(c.s.total), sub ? sub(c.s.total) : null, c, i, colFn ? colFn(c.s.total) : null)).join('')}</tr>`)
      .join('');
    // Taux de distribution (valeur) par catégorie
    const catLabels = [...new Set(cols.flatMap((c) => c.s.cats.map((x) => x.label)))].sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a);
      const ib = CAT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
    body += `<tr><td colspan="${cols.length + 1}" style="${cell({ bg: C.soft, bold: true, color: C.dark })}">Taux de distribution en valeur par catégorie (objectif ${fmt(TARGET)} %)</td></tr>`;
    body += catLabels
      .map((lab, i) => `<tr>${td(esc(lab), { bg: zebra(i), bold: true })}${cols
        .map((c) => {
          const x = c.s.cats.find((y) => y.label === lab);
          return x ? cellMS(fmtPct(x.tx_dist_val), money(x.dist_montant), c, i, rateColor(x.tx_dist_val)) : td('—', { align: 'right', bg: bgOf(c, i), color: C.muted });
        })
        .join('')}</tr>`)
      .join('');
    const heads = [['Indicateur', 'left'], ...cols.map((c) => [`${c.period}<div style="font-size:9px;font-weight:400;">${esc(c.tag)}</div>`, 'right'])];

    // Tendance : taux de distribution (valeur), de paiement et de recouvrement par période
    const H = 90;
    const series3 = [
      ['tx_dist_val', 'Distribution (valeur)', C.green],
      ['tx_paiement', 'Paiement (nombre)', C.mid],
      ['tx_recouv', 'Recouvrement (valeur)', C.dark],
    ];
    const bars = cols
      .map((c) => {
        const t = c.s.total;
        const bs = series3
          .map(([k, , col]) => {
            const v = Math.min(100, t[k] || 0);
            const h = Math.max(1, Math.round((v / 100) * H));
            return `<td valign="bottom" align="center" style="padding:0 1px;"><div style="font-family:${FONT};font-size:8px;color:${C.muted};height:11px;">${fmtDec(t[k], 0)}</div><table cellpadding="0" cellspacing="0" align="center"><tr><td width="16" height="${h}" bgcolor="${col}" style="font-size:0;line-height:0;">&nbsp;</td></tr></table></td>`;
          })
          .join('');
        return `<td valign="bottom" align="center" style="padding:0 8px;"><table cellpadding="0" cellspacing="0"><tr>${bs}</tr></table><div style="font-family:${FONT};font-size:9.5px;color:${C.text};padding-top:4px;font-weight:${c.live ? 700 : 400};">${c.period}</div></td>`;
      })
      .join('');
    const trend = `<tr><td style="padding:14px 28px 0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.softer};border:1px solid ${C.border};">
      <tr><td style="padding:10px 14px 0 14px;font-family:${FONT};font-size:11.5px;font-weight:700;color:${C.dark};">Tendance : taux de distribution, de paiement et de recouvrement (%) · objectif de distribution ${fmt(TARGET)} %</td></tr>
      <tr><td style="padding:8px 14px 4px 14px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${bars}</tr></table></td></tr>
      <tr><td style="padding:0 14px 10px 14px;font-family:${FONT};font-size:10.5px;color:${C.muted};">${series3.map(([, l, col]) => `<span style="display:inline-block;width:10px;height:10px;background:${col};vertical-align:middle;"></span>&nbsp;${l}`).join(' &nbsp;&nbsp; ')}</td></tr></table></td></tr>`;
    return tbl(heads, body) + trend;
  }

  const glossary = [
    ['Facture distribuée', 'Facture dont le message WhatsApp a été accepté par WhatsApp : statut sent (envoyé), delivered (délivré) ou read (lu).'],
    ['Taux de distribution (nombre)', 'Factures distribuées ÷ factures générées.'],
    ['Taux de distribution (valeur)', `Montant des factures distribuées ÷ montant des factures générées : indicateur de l'objectif de ${fmt(TARGET)} %.`],
    ['Reste pour l’objectif', `${fmt(TARGET)} % × montant généré − montant distribué : montant encore à distribuer.`],
    ['Contacts validés', 'Factures dont le numéro WhatsApp du client est validé (taux = validés ÷ générées).'],
    ['Non distribuées', 'En attente d’envoi (contact valide), échec, ignorées, sans contact WhatsApp valide (situations exclusives).'],
    ['Taux de paiement', 'Factures payées ÷ factures générées.'],
    ['Taux de recouvrement', 'Montant encaissé ÷ montant des factures générées.'],
    ['Variation vs M-1', 'Écart en points avec le cycle précédent au même jour de cycle. Le cycle court du 6 d’un mois au 5 du mois suivant.'],
    ['Clôture', 'Photo du rapport final du 5 à 17 h : sert de référence dans l’évolution mensuelle.'],
  ];
  const glossaryBlock = tbl([['Terme', 'left'], ['Définition', 'left']], glossary.map(([t, d], i) => `<tr>${td(esc(t), { bg: zebra(i), bold: true, color: C.dark })}${td(esc(d), { bg: zebra(i) })}</tr>`).join(''));

  const signatureBlock = `<tr><td style="padding:26px 28px 0 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};background:${C.softer};"><tr>
      <td width="5" bgcolor="${C.green}" style="background:${C.green};">&nbsp;</td>
      <td style="padding:16px 20px;font-family:${FONT};">
        <div style="font-size:10.5px;color:${C.muted};margin-bottom:6px;">Rapport préparé par</div>
        <div style="font-size:15px;font-weight:700;color:${C.dark};">Patrick Tondjou Dontegho</div>
        <div style="font-size:12px;color:${C.text};margin-top:2px;">Assistant Analyse des données</div>
        <div style="font-size:12px;color:${C.mid};font-weight:600;margin-top:2px;">SDFACT · Reporting et qualité de la facturation</div>
        <div style="font-size:11.5px;color:${C.text};margin-top:10px;line-height:1.7;">
          ✉ <a href="mailto:patrick.tondjou@camlight.cm" style="color:${C.dark};text-decoration:none;">patrick.tondjou@camlight.cm</a><br/>
          ☎ <a href="tel:+237690062737" style="color:${C.dark};text-decoration:none;">+237 690 06 27 37</a>
        </div>
      </td></tr></table></td></tr>`;

  const finalBadge = data.isFinal
    ? `<div style="margin-top:8px;"><span style="display:inline-block;background:${C.green};color:${C.dark};font-size:11px;font-weight:700;padding:3px 10px;">RAPPORT FINAL · CLÔTURE DU CYCLE</span></div>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="fr"><head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${data.isFinal ? 'Rapport final — ' : ''}Direction commerciale — Distribution WhatsApp — Cycle ${data.cycle}/${data.annee}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.page};font-size:1px;">${esc(`CA distribué par WhatsApp : ${fmtPct(T.tx_dist_val)} (objectif ${fmt(TARGET)} %) · recouvrement ${fmtPct(T.tx_recouv)} · ${fmt(T.nb - T.dist_nb)} factures non distribuées`)}</div>
<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
<tr><td align="center" style="padding:20px 8px;">
<table width="900" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:900px;max-width:900px;background:#ffffff;border:1px solid ${C.border};">
  <tr><td bgcolor="${C.dark}" style="background:${C.dark};padding:26px 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle" style="font-family:${FONT};">
        <div style="font-size:12px;color:#b9e8cf;">SOCADEL · Direction commerciale</div>
        <div style="font-size:24px;font-weight:700;color:#ffffff;margin-top:6px;">Distribution des factures par WhatsApp</div>
        <div style="font-size:12px;color:#d6f3e3;margin-top:4px;">Objectif ${fmt(TARGET)} % du CA distribué · ${esc(cycleLabel)}</div>
      </td>
      <td valign="middle" align="right" style="font-family:${FONT};">
        <div style="font-size:11px;color:#b9e8cf;">Situation au</div>
        <div style="font-size:15px;font-weight:600;color:#ffffff;margin-top:4px;">${esc(dateLabel)}</div>
        ${finalBadge}
      </td></tr></table>
  </td></tr>
  <tr><td bgcolor="${C.green}" style="background:${C.green};height:4px;font-size:0;line-height:0;">&nbsp;</td></tr>

  <tr><td style="padding:22px 22px 6px 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cardObjectif}${cardRecouv}</tr></table></td></tr>
  ${kpiRows}

  ${S('Messages clés', 'Situation, points d’attention et actions pour atteindre l’objectif')}
  <tr><td style="padding:0 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${insightBox('Situation', ins.facts, C.green)}
    ${insightBox('Points d’attention', ins.alerts, C.amber)}
    ${insightBox('Actions recommandées', ins.recos, C.dark)}
  </tr></table></td></tr>

  ${S('Pourquoi les factures ne sont pas distribuées', 'Raisons, montants, poids dans l’objectif et actions à entreprendre')}
  ${reasonsBlock()}

  ${S('Paiement : factures distribuées vs non distribuées', 'Effet de la distribution WhatsApp sur le paiement')}
  ${paymentBlock()}

  ${S('Comportement des catégories', 'Toutes catégories (BT, CCOM, GC, MT…) : distribution, objectif et paiement')}
  ${perfTable(sum.cats, 'Catégorie')}

  ${S(`Focus ${FOCUS_CATEGORY} par région`, `Catégorie ${FOCUS_CATEGORY} (gros clients) : performance de chaque région, classée par reste à distribuer`)}
  ${perfTable(data.focusRegions, 'Région')}

  ${S('Performance des régions', 'Toutes catégories, classées par reste à distribuer pour atteindre l’objectif')}
  ${perfTable(data.regions, 'Région')}

  ${S('Agences à fort enjeu', `Les ${TOP_AGENCES} agences avec le plus de CA restant à distribuer (liste complète en pièce jointe)`)}
  ${perfTable(data.agences, 'Agence', { showParent: true, limit: TOP_AGENCES, foot: false })}

  ${S('Progression dans le cycle', 'Cumul en % du CA généré, jour par jour : cycle en cours vs cycle précédent')}
  <tr><td style="padding:0 28px;">
    ${dualChart(`Taux de distribution en valeur (% du CA généré) · objectif ${fmt(TARGET)} %`, 'cur_dist', 'prev_dist', ok ? C.green : C.amber)}
    ${dualChart('Taux de paiement (% des factures générées payées)', 'cur_pay', 'prev_pay', C.mid)}
    ${dualChart('Taux de recouvrement (% du montant généré encaissé)', 'cur_rec', 'prev_rec', C.dark)}
  </td></tr>

  ${S('Évolution mensuelle', 'Clôtures des cycles précédents et cycle en cours : distribution, paiement et recouvrement')}
  ${monthlyBlock()}

  ${S('Repères')}
  ${glossaryBlock}
  ${signatureBlock}

  <tr><td style="padding:28px 28px 24px 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${C.border};"><tr><td style="padding-top:12px;font-family:${FONT};font-size:10px;line-height:1.6;color:#8a9a92;">
      Rapport automatique généré le ${esc(generatedLabel)} (heure de Douala) · factures du cycle ${data.cycle}/${data.annee} (émission à venir), toutes catégories.<br/>
      ${data.isFinal ? 'Rapport final : la photo de clôture est archivée dans l’historique mensuel. ' : ''}Détail par agence et par région × catégorie : pièces jointes.
    </td></tr></table>
  </td></tr>
</table></td></tr></table>
</body></html>`;
  return compactStyles(html.replace(/>\s+</g, '><').replace(/\n\s*/g, ''));
}

/* ───────────────────────── CSV ───────────────────────── */
function csv(head, rows) {
  const e = (v) => {
    const s = v == null ? '' : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\uFEFF' + [head.map(e).join(';'), ...rows.map((r) => r.map(e).join(';'))].join('\n');
}
const perfRow = (r) => [r.nb, Math.round(r.montant), r.tx_valide, r.dist_nb, r.tx_dist_nb, Math.round(r.dist_montant), r.tx_dist_val, Math.round(r.reste), r.paid_nb, r.tx_paiement, Math.round(r.paid_montant), r.tx_recouv];
const PERF_HEAD = ['Factures', 'Montant généré', 'Taux contacts validés (%)', 'Distribuées', 'Taux distribution nombre (%)', 'Montant distribué', 'Taux distribution valeur (%)', `Reste pour ${TARGET} %`, 'Payées', 'Taux paiement (%)', 'Montant payé', 'Taux recouvrement (%)'];
const buildAgencesCsv = (data) => csv(['Agence', 'Division', 'Région', ...PERF_HEAD], data.agences.map((r) => [r.label, r.parent, r.region, ...perfRow(r)]));
const buildRegionsCsv = (data) => csv(['Catégorie', ...PERF_HEAD], data.sum.cats.map((r) => [r.label, ...perfRow(r)]));

/* ───────────────────────── Envoi email ───────────────────────── */
function buildTransporter() {
  const host = process.env.REPORT_SMTP_HOST;
  const user = process.env.REPORT_SMTP_USER;
  const pass = process.env.REPORT_SMTP_PASSWORD;
  if (!host || !user) {
    const emailService = require('./email.service');
    return emailService.transporter || (typeof emailService.getTransporter === 'function' ? emailService.getTransporter() : null);
  }
  return nodemailer.createTransport({
    host,
    port: parseInt(process.env.REPORT_SMTP_PORT || '587', 10),
    secure: String(process.env.REPORT_SMTP_SECURE || 'false').toLowerCase() === 'true',
    auth: { user, pass },
  });
}

/** opts.final : rapport final de clôture (le 5 à 17 h) → cycle déterminé par la date, photo archivée */
async function sendCaReportEmail({ to, cc, final = false } = {}) {
  const recipients =
    to ||
    process.env.SOCADEL_CA_REPORT_EMAIL_TO ||
    process.env.SOCADEL_INVOICE_REPORT_EMAIL_TO ||
    process.env.REPORT_EMAIL_TO ||
    'patrick.tondjou@camlight.cm';

  const data = await buildCaReportData({ final });
  if (final) {
    try {
      logger.info(`[SOCADEL-CA] Archivage clôture : ${JSON.stringify(await saveSnapshot(data))}`);
    } catch (err) {
      logger.error(`[SOCADEL-CA] Archivage clôture ÉCHEC: ${err.message}`);
    }
  }
  const html = buildCaReportHtml(data);
  const day = ymd(data.today);
  logger.info(`[SOCADEL-CA] HTML=${html.length} o`);
  try {
    fs.writeFileSync('/tmp/socadel-ca-report.html', html, 'utf8');
  } catch (err) {
    logger.warn(`[SOCADEL-CA] écriture /tmp: ${err.message}`);
  }

  const T = data.sum.total;
  const subject = `Socadel — ${final ? 'RAPPORT FINAL · Clôture ' : ''}Direction commerciale · Distribution WhatsApp — Cycle ${data.cycle}/${data.annee} — ${day}`;
  const text =
    `Direction commerciale — distribution des factures par WhatsApp — cycle ${data.cycle}/${data.annee} — ${day}\n` +
    `Factures générées : ${T.nb} (${Math.round(T.montant)} FCFA) · contacts validés : ${T.tx_valide} %\n` +
    `Distribuées : ${T.dist_nb} (${T.tx_dist_nb} %) · CA distribué : ${T.tx_dist_val} % (objectif ${TARGET} %)\n` +
    `Payées : ${T.paid_nb} (${T.tx_paiement} %) · recouvrement : ${T.tx_recouv} %\n` +
    `\n--\nPatrick Tondjou Dontegho\nAssistant Analyse des données\nSDFACT - Reporting et qualité de la facturation\npatrick.tondjou@camlight.cm | +237 690 06 27 37\n`;

  const transporter = buildTransporter();
  if (!transporter) throw new Error('Aucun transporter SMTP disponible pour le rapport');
  const from = process.env.REPORT_EMAIL_FROM || process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
  if (typeof transporter.verify === 'function') {
    try {
      await withTimeout(transporter.verify(), 15000, 'smtp.verify');
    } catch (err) {
      logger.warn(`[SOCADEL-CA] SMTP verify: ${err.message}`);
    }
  }
  const info = await withTimeout(
    transporter.sendMail({
      from,
      to: recipients,
      cc: cc || process.env.SOCADEL_CA_REPORT_EMAIL_CC || undefined,
      subject,
      html,
      text,
      attachments: [
        { filename: `socadel-dc-agences-${day}.csv`, content: Buffer.from(buildAgencesCsv(data), 'utf8'), contentType: 'text/csv; charset=utf-8' },
        { filename: `socadel-dc-categories-${day}.csv`, content: Buffer.from(buildRegionsCsv(data), 'utf8'), contentType: 'text/csv; charset=utf-8' },
      ],
    }),
    120000,
    'sendMail'
  );
  logger.info(`[SOCADEL-CA] Email OK id=${info.messageId}`);
  return { success: true, final, to: recipients, date: day, period: data.period, messageId: info.messageId };
}

module.exports = {
  buildCaReportData,
  buildCaReportHtml,
  buildAgencesCsv,
  buildRegionsCsv,
  sendCaReportEmail,
  saveSnapshot,
  summarizeCube,
  classify,
  cycleForDate,
  cycleBounds,
};
