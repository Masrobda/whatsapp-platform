// api/src/services/socadel-top-management-report.service.js
// Rapport TOP MANAGEMENT — Direction Générale / Commerciale / Régionale
// Règle métier : un message 'sent' est considéré DISTRIBUÉ.
'use strict';

const fs = require('fs');
const nodemailer = require('nodemailer');
const { query } = require('../config/database');
const logger = require('../utils/logger');
const { syncInvoicePhones } = require('../scripts/sync-invoice-phones.cron');

const QUERY_TIMEOUT_MS = parseInt(process.env.SOCADEL_TOP_QUERY_TIMEOUT_MS || '90000', 10);
const TARGET_DISTRIBUTION = parseFloat(process.env.SOCADEL_TOP_TARGET_DISTRIBUTION || '80'); // % factures distribuées / total
const FOCUS_CATEGORY = (process.env.SOCADEL_TOP_FOCUS_CATEGORY || 'CCOM').toUpperCase();
const ALL_CATEGORIES = (process.env.SOCADEL_TOP_CATEGORIES || 'BT,CCOM,GC,MT').split(',').map((s) => s.trim().toUpperCase());

/* ─────────── Helpers (self-contained) ─────────── */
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
const pct = (num, den) => (!den || den <= 0 ? 0 : Math.round((Number(num) / Number(den)) * 1000) / 10);
const pad = (n) => String(n).padStart(2, '0');
const toDay = (v) => {
  if (v instanceof Date) return v;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(v);
};
const ymd = (v) => { const d = toDay(v); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dm = (v) => { if (!v) return '—'; const d = toDay(v); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };
const dmUtc = (d) => `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Timeout ${label} ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function runLimited(tasks, limit = 6) {
  const results = new Array(tasks.length);
  let idx = 0;
  const worker = async () => { while (true) { const i = idx++; if (i >= tasks.length) return; results[i] = await tasks[i](); } };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
async function step(label, fn, fallback) {
  const t0 = Date.now();
  try {
    const r = await withTimeout(fn(), QUERY_TIMEOUT_MS, label);
    logger.info(`[SOCADEL-TOP] ${label} OK (+${Date.now() - t0}ms)`);
    return r;
  } catch (err) {
    logger.error(`[SOCADEL-TOP] ${label} ÉCHEC: ${err.message}`);
    if (fallback === undefined) throw err;
    return fallback;
  }
}

/* ─────────── Cycle ─────────── */
const todayDouala = () => new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10);
function cycleForDate(ymdStr) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  if (d >= 6) return { annee: y, cycle: m };
  return m === 1 ? { annee: y - 1, cycle: 12 } : { annee: y, cycle: m - 1 };
}
function cycleBounds(annee, cycle) {
  const start = new Date(Date.UTC(annee, cycle - 1, 6));
  const end = new Date(Date.UTC(annee, cycle, 5));
  return { start, end, length: Math.round((end - start) / 86400000) + 1 };
}
const periodOf = (annee, cycle) => annee * 100 + cycle;
const cycleDayOf = (ymdStr, annee, cycle) => Math.floor((Date.parse(ymdStr) - cycleBounds(annee, cycle).start.getTime()) / 86400000) + 1;

async function resolveCycle(opts = {}) {
  const y = opts.annee || process.env.SOCADEL_TOP_YEAR;
  const c = opts.cycle || process.env.SOCADEL_TOP_CYCLE;
  if (y && c) return { annee: +y, cycle: +c };
  const exists = async (k) =>
    (await query('SELECT 1 FROM mysql_invoices_all WHERE cycle = $1 AND annee = $2 LIMIT 1', [k.cycle, k.annee])).rows.length > 0;
  const cand = cycleForDate(opts.today || todayDouala());
  if (await exists(cand)) return cand;
  if (!opts.final) {
    const prev = cand.cycle === 1 ? { annee: cand.annee - 1, cycle: 12 } : { annee: cand.annee, cycle: cand.cycle - 1 };
    if (await exists(prev)) return prev;
  }
  const r = await query(`SELECT annee, cycle FROM mysql_invoices_all WHERE annee IS NOT NULL AND cycle IS NOT NULL
    ORDER BY annee DESC, cycle DESC LIMIT 1`);
  if (!r.rows[0]) throw new Error('Aucune facture dans mysql_invoices_all');
  return { annee: r.rows[0].annee, cycle: r.rows[0].cycle };
}

/* ─────────── SQL — la grande différence : distributed = sent + delivered + read ─────────── */
const BASE = `
WITH t AS (SELECT (NOW() AT TIME ZONE 'Africa/Douala')::date AS today),
r AS (
  SELECT
    COALESCE(NULLIF(i.region, ''),    'Non renseigné') AS region,
    COALESCE(NULLIF(i.division, ''),  'Non renseigné') AS division,
    COALESCE(NULLIF(i.agence, ''),    'Non renseigné') AS agence,
    COALESCE(NULLIF(i.categorie, ''), 'Non renseigné') AS categorie,
    i.nom_client, i.numero_contrat, i.numero_facture,
    COALESCE(i.montant, 0)::float8 AS montant,
    COALESCE(i.whatsapp_status, 'pending') AS st,
    i.whatsapp_sent_at AS sent_at,
    i.whatsapp_error AS err,
    (i.contact_ws_status = 'valid') AS is_valid,
    (p.num_rec IS NOT NULL AND COALESCE(p.montant_paye, 0) > 0) AS paid,
    COALESCE(p.montant_paye, 0)::float8 AS montant_paye,
    CASE WHEN p.date_paiement ~ '^[0-9]{2}/[0-9]{2}/[0-9]{2}$'
         THEN to_date(p.date_paiement, 'DD/MM/YY') END AS pay_date,
    (i.whatsapp_sent_at AT TIME ZONE 'Africa/Douala')::date AS sent_day
  FROM mysql_invoices_all i
  LEFT JOIN oracle_payments p ON p.num_rec = i.numero_facture
  WHERE i.cycle = $1 AND i.annee = $2
),
b AS (
  SELECT r.*,
    t.today,
    (r.st IN ('sent', 'delivered', 'read', 'failed')) AS tried,
    -- ✅ RÈGLE TOP MANAGEMENT : sent = distribué
    (r.st IN ('sent', 'delivered', 'read')) AS distributed,
    CASE WHEN r.paid AND r.pay_date IS NOT NULL AND r.sent_day IS NOT NULL
         THEN r.pay_date - r.sent_day END AS delay_pay
  FROM r CROSS JOIN t
)`;

const METRICS = `
  COUNT(*)::int AS total,
  COALESCE(SUM(montant), 0)::float8 AS montant,
  COUNT(DISTINCT numero_contrat)::int AS contrats,
  COUNT(*) FILTER (WHERE is_valid)::int AS valides,
  COUNT(*) FILTER (WHERE distributed)::int AS distribuees,
  COALESCE(SUM(montant) FILTER (WHERE distributed), 0)::float8 AS montant_distribue,
  COUNT(*) FILTER (WHERE st = 'sent')::int AS sent,
  COUNT(*) FILTER (WHERE st = 'delivered')::int AS delivered,
  COUNT(*) FILTER (WHERE st = 'read')::int AS read_count,
  COUNT(*) FILTER (WHERE st = 'failed')::int AS failed,
  COUNT(*) FILTER (WHERE st = 'pending')::int AS pending,
  COUNT(*) FILTER (WHERE st = 'processing')::int AS processing,
  COUNT(*) FILTER (WHERE st = 'queued')::int AS queued,
  COUNT(*) FILTER (WHERE st = 'skipped')::int AS skipped,
  COUNT(*) FILTER (WHERE paid)::int AS payees_total,
  COALESCE(SUM(montant_paye) FILTER (WHERE paid), 0)::float8 AS montant_paye_total,
  COALESCE(SUM(montant) FILTER (WHERE paid), 0)::float8 AS montant_fact_payees_total,
  COUNT(*) FILTER (WHERE distributed AND paid)::int AS payees_distribuees,
  COALESCE(SUM(montant_paye) FILTER (WHERE distributed AND paid), 0)::float8 AS montant_paye_distribuees
`;

const SUM_KEYS = ['total','montant','valides','distribuees','montant_distribue','sent','delivered','read_count','failed',
  'payees_total','montant_paye_total','payees_distribuees','montant_paye_distribuees'];

function enrich(r) {
  const o = { ...r };
  o.tx_valide = pct(r.valides, r.total);
  o.tx_distribution = pct(r.distribuees, r.total);
  o.tx_distribution_montant = pct(r.montant_distribue, r.montant);
  o.tx_objectif_atteint = Math.min(100, pct(o.tx_distribution, TARGET_DISTRIBUTION));
  o.ecart_objectif_pt = Math.max(0, Math.round((TARGET_DISTRIBUTION - o.tx_distribution) * 10) / 10);
  o.factures_manquantes_objectif = Math.max(0, Math.ceil((r.total * TARGET_DISTRIBUTION) / 100) - Number(r.distribuees || 0));
  o.montant_manquant_objectif = Math.max(0, (Number(r.montant || 0) * TARGET_DISTRIBUTION) / 100 - Number(r.montant_distribue || 0));
  o.tx_paiement = pct(r.payees_total, r.total);
  o.tx_paiement_distribuees = pct(r.payees_distribuees, r.distribuees);
  o.tx_recouv = pct(r.montant_paye_total, r.montant);
  o.tx_recouv_distribue = pct(r.montant_paye_distribuees, r.montant_distribue);
  o.tx_echec = pct(r.failed, r.distribuees + r.failed);
  return o;
}

function sumRows(rows) {
  const s = Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
  for (const r of rows) for (const k of SUM_KEYS) s[k] += Number(r[k] || 0);
  return enrich(s);
}
const run = async (sql, params) => (await query(sql, params)).rows;

/* ─────────── Fetch ─────────── */
async function fetchGlobal(p) {
  const rows = await run(
    `${BASE} SELECT ${METRICS}, (SELECT today FROM t) AS today,
       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY delay_pay::float8)
         FILTER (WHERE distributed AND paid AND delay_pay >= 0) AS pay_med,
       PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY delay_pay::float8)
         FILTER (WHERE distributed AND paid AND delay_pay >= 0) AS pay_p90,
       AVG(delay_pay) FILTER (WHERE distributed AND paid AND delay_pay >= 0)::float8 AS pay_avg,
       COUNT(*) FILTER (WHERE distributed AND paid AND delay_pay < 0)::int AS payees_avant_dist
     FROM b`,
    [p.cycle, p.annee]
  );
  return rows[0];
}

const fetchByCat = (p) =>
  run(`${BASE} SELECT categorie AS label, ${METRICS} FROM b GROUP BY 1 ORDER BY total DESC`, [p.cycle, p.annee])
    .then((rows) => rows.map(enrich));

const fetchByRegion = (p) =>
  run(`${BASE} SELECT region AS label, ${METRICS} FROM b GROUP BY 1 ORDER BY total DESC`, [p.cycle, p.annee])
    .then((rows) => rows.map(enrich));

const fetchFocusRegion = (p) =>
  run(`${BASE} SELECT region AS label, ${METRICS} FROM b WHERE UPPER(categorie) = $3 GROUP BY 1 ORDER BY total DESC`,
      [p.cycle, p.annee, FOCUS_CATEGORY])
    .then((rows) => rows.map(enrich));

const fetchNonDistribReasons = (p) =>
  run(`${BASE}
    SELECT
      CASE
        WHEN NOT is_valid THEN 'Contact WhatsApp non valide'
        WHEN st = 'pending' THEN 'En attente d''envoi'
        WHEN st = 'processing' THEN 'En cours de traitement'
        WHEN st = 'queued' THEN 'En file d''attente (limite Meta)'
        WHEN st = 'failed' THEN 'Échec d''envoi WhatsApp'
        WHEN st = 'skipped' THEN 'Ignorée (règle métier)'
        ELSE 'Autre'
      END AS reason,
      COUNT(*)::int AS nb,
      COALESCE(SUM(montant), 0)::float8 AS montant
    FROM b WHERE NOT distributed
    GROUP BY 1 ORDER BY nb DESC`, [p.cycle, p.annee]);

const fetchErrorsDetail = (p) =>
  run(`${BASE} SELECT LEFT(err, 100) AS err, COUNT(*)::int AS nb, COALESCE(SUM(montant), 0)::float8 AS montant
    FROM b WHERE st = 'failed' AND err IS NOT NULL AND err <> ''
    GROUP BY 1 ORDER BY nb DESC LIMIT 6`, [p.cycle, p.annee]);

// Évolution : jours du cycle écoulés (J1..J courant) avec distribution/paiement
const fetchEvolution = (p, today, cycleStart, cycleEnd) =>
  run(`${BASE}, d AS (
    SELECT generate_series(
      $3::date,
      LEAST($4::date, $5::date),
      '1 day'::interval
    )::date AS jour
  ),
  s AS (
    SELECT sent_day AS jour, COUNT(*)::int AS nb, COALESCE(SUM(montant),0)::float8 AS montant
    FROM b WHERE distributed AND sent_day IS NOT NULL GROUP BY 1
  ),
  pm AS (
    SELECT pay_date AS jour, COUNT(*)::int AS nb, COALESCE(SUM(montant_paye),0)::float8 AS montant
    FROM b WHERE paid AND pay_date IS NOT NULL GROUP BY 1
  )
  SELECT d.jour,
    COALESCE(s.nb, 0) AS distribuees_jour,
    COALESCE(s.montant, 0) AS montant_distribue_jour,
    COALESCE(pm.nb, 0) AS payees_jour,
    COALESCE(pm.montant, 0) AS montant_paye_jour
  FROM d
  LEFT JOIN s ON s.jour = d.jour
  LEFT JOIN pm ON pm.jour = d.jour
  ORDER BY d.jour`,
    [p.cycle, p.annee, ymd(cycleStart), ymd(cycleEnd), today]
  );

async function fetchValidContacts() {
  const rows = await run(`
    WITH contacts AS (
      SELECT TRIM(service_no) AS service_no,
        NULLIF(TRIM(numero_telephone), '') AS phone
      FROM socadel_contacts
      WHERE service_no IS NOT NULL AND TRIM(service_no) <> ''
    ),
    valides_phones AS (
      SELECT DISTINCT NULLIF(TRIM(telephone), '') AS phone
      FROM db_client_valid WHERE telephone IS NOT NULL AND TRIM(telephone) <> ''
    ),
    contacts_phones AS (SELECT DISTINCT phone FROM contacts WHERE phone IS NOT NULL),
    all_phones AS (SELECT phone FROM contacts_phones UNION SELECT phone FROM valides_phones)
    SELECT
      (SELECT COUNT(*)::int FROM contacts) AS cible,
      (SELECT COUNT(*)::int FROM all_phones) AS total_unique`);
  const r = rows[0] || {};
  const cible = Number(r.cible || 0);
  const total_unique = Number(r.total_unique || 0);
  return {
    cible,
    total_unique,
    couverture: pct(total_unique, cible),
    reste_a_collecter: Math.max(0, cible - total_unique),
  };
}

/* ─────────── Build ─────────── */
async function buildTopReportData(opts = {}) {
  const t0 = Date.now();
  if (!opts.skipSync) {
    try {
      const sync = await syncInvoicePhones();
      logger.info(`[SOCADEL-TOP] Pré-sync téléphones OK : ${sync.rowCount} resync, ${sync.flagged} flagged (${sync.ms}ms)`);
    } catch (err) {
      logger.error(`[SOCADEL-TOP] Pré-sync téléphones ÉCHEC: ${err.message} — poursuite`);
    }
  }

  const today = todayDouala();
  const p = await resolveCycle({ ...opts, today });
  const period = periodOf(p.annee, p.cycle);
  const bounds = cycleBounds(p.annee, p.cycle);
  const cycleDay = cycleDayOf(today, p.annee, p.cycle);
  const daysRemaining = Math.max(0, bounds.length - cycleDay);
  logger.info(`[SOCADEL-TOP] Collecte cycle ${p.cycle}/${p.annee} (J${cycleDay}/${bounds.length})…`);

  const tasks = [
    () => step('global', () => fetchGlobal(p)),
    () => step('catégories', () => fetchByCat(p), []),
    () => step('régions', () => fetchByRegion(p), []),
    () => step('focus CCOM par région', () => fetchFocusRegion(p), []),
    () => step('raisons non distribuées', () => fetchNonDistribReasons(p), []),
    () => step('erreurs détail', () => fetchErrorsDetail(p), []),
    () => step('évolution journalière', () => fetchEvolution(p, today, bounds.start, bounds.end), []),
    () => step('contacts valides', () => fetchValidContacts(), { cible: 0, total_unique: 0, couverture: 0, reste_a_collecter: 0 }),
  ];
  const [globalRow, byCat, byRegion, focusRegion, nonDistrib, errorsDetail, evolution, contacts] =
    await runLimited(tasks, 6);

  const g = enrich(globalRow);

  // Factures restantes pour 80 % + rythme requis
  const ecartFactures = Math.max(0, Math.ceil((g.total * TARGET_DISTRIBUTION) / 100) - g.distribuees);
  const rythmeRequisJour = daysRemaining > 0 ? ecartFactures / daysRemaining : 0;
  const rythmeActuelJour = cycleDay > 0 ? g.distribuees / cycleDay : 0;
  const enAvance = rythmeActuelJour >= rythmeRequisJour;

  // Cumul évolution
  let cumFact = 0;
  let cumMontant = 0;
  let cumPay = 0;
  let cumPayMontant = 0;
  const evolutionCumul = (evolution || []).map((d) => {
    cumFact += Number(d.distribuees_jour || 0);
    cumMontant += Number(d.montant_distribue_jour || 0);
    cumPay += Number(d.payees_jour || 0);
    cumPayMontant += Number(d.montant_paye_jour || 0);
    return {
      jour: d.jour,
      distribuees_jour: d.distribuees_jour,
      montant_distribue_jour: d.montant_distribue_jour,
      payees_jour: d.payees_jour,
      montant_paye_jour: d.montant_paye_jour,
      cumul_factures: cumFact,
      cumul_montant: cumMontant,
      cumul_payees: cumPay,
      cumul_montant_paye: cumPayMontant,
      taux_distribution_cumul: pct(cumFact, g.total),
      taux_montant_cumul: pct(cumMontant, g.montant),
      taux_paiement_cumul: pct(cumPay, g.total),
      taux_recouv_cumul: pct(cumPayMontant, g.montant),
    };
  });

  // Total non distribué pour les raisons
  const nonDistribTotal = (nonDistrib || []).reduce((a, r) => a + Number(r.nb || 0), 0);
  const nonDistribMontant = (nonDistrib || []).reduce((a, r) => a + Number(r.montant || 0), 0);

  return {
    generatedAt: new Date().toISOString(),
    cycle: p.cycle, annee: p.annee, period,
    cycleStart: bounds.start, cycleEnd: bounds.end,
    cycleLength: bounds.length, cycleDay, daysRemaining,
    today: g.today || today,
    isFinal: !!opts.final,
    target: TARGET_DISTRIBUTION,
    focusCategory: FOCUS_CATEGORY,
    allCategories: ALL_CATEGORIES,
    global: g,
    contacts,
    byCat, byRegion, focusRegion,
    nonDistrib: { rows: nonDistrib || [], total: nonDistribTotal, montant: nonDistribMontant },
    errorsDetail: errorsDetail || [],
    evolution: evolutionCumul,
    objectif: {
      ecartFactures,
      rythmeRequisJour: Math.round(rythmeRequisJour),
      rythmeActuelJour: Math.round(rythmeActuelJour),
      enAvance,
      montantManquant: g.montant_manquant_objectif,
    },
  };
}

/* ─────────── Insights ─────────── */
function buildInsights(data) {
  const g = data.global;
  const facts = [], alerts = [], recos = [];

  facts.push(`<b>${fmt(g.distribuees)}</b> factures distribuées sur <b>${fmt(g.total)}</b> générées — taux <b>${fmtPct(g.tx_distribution)}</b> (objectif ${data.target} %).`);
  facts.push(`<b>${money(g.montant_distribue)}</b> distribués sur <b>${money(g.montant)}</b> facturés — <b>${fmtPct(g.tx_distribution_montant)}</b> du montant.`);
  facts.push(`<b>${fmt(g.payees_total)}</b> factures payées (<b>${fmtPct(g.tx_paiement)}</b>) · montant <b>${money(g.montant_paye_total)}</b> · recouvrement <b>${fmtPct(g.tx_recouv)}</b>.`);

  if (data.objectif.ecartFactures > 0) {
    alerts.push(`Il reste <b>${fmt(data.objectif.ecartFactures)}</b> factures à distribuer pour atteindre l'objectif de ${data.target} % sur ${data.cycleLength - data.cycleDay} jour(s) restant(s) → rythme requis <b>${fmt(data.objectif.rythmeRequisJour)}/j</b> vs actuel <b>${fmt(data.objectif.rythmeActuelJour)}/j</b>.`);
  } else {
    alerts.push(`Objectif ${data.target} % <b>atteint</b> (${fmtPct(g.tx_distribution)}).`);
  }
  if (data.nonDistrib.total > 0) {
    alerts.push(`<b>${fmt(data.nonDistrib.total)}</b> factures non distribuées (${money(data.nonDistrib.montant)}), principal motif : ${esc(data.nonDistrib.rows[0]?.reason || '—')}.`);
  }
  if (g.tx_recouv < 50) {
    alerts.push(`Taux de recouvrement <b>${fmtPct(g.tx_recouv)}</b> — sous la barre des 50 %, plan de relance prioritaire requis.`);
  }
  if (data.contacts.reste_a_collecter > 0) {
    alerts.push(`<b>${fmt(data.contacts.reste_a_collecter)}</b> contacts WhatsApp encore à collecter (cible : ${fmt(data.contacts.cible)}).`);
  }
  if (!alerts.length) alerts.push('Aucune alerte majeure sur la période.');

  recos.push('Concentrer l\'effort de distribution sur les 20 % de factures au plus fort montant (impact maximal sur le taux de recouvrement).');
  if (data.objectif.ecartFactures > 0) recos.push(`Augmenter la cadence d'envoi de <b>${fmt(data.objectif.rythmeRequisJour - data.objectif.rythmeActuelJour)}/j</b> pour tenir l'objectif ${data.target} % d'ici la clôture.`);
  if (data.nonDistrib.rows.some((r) => r.reason === 'Contact WhatsApp non valide')) recos.push('Lancer une campagne de collecte de numéros WhatsApp sur les agences à fort volume de contacts invalides.');
  if (data.nonDistrib.rows.some((r) => r.reason.startsWith('Échec'))) recos.push('Analyser les erreurs d\'envoi avec l\'opérateur WhatsApp Business (rate limit, qualité Meta) et re-tenter les factures en échec.');
  const focusCat = (data.byCat || []).find((c) => c.label.toUpperCase() === FOCUS_CATEGORY);
  if (focusCat && focusCat.tx_distribution < data.target) recos.push(`Focus ${FOCUS_CATEGORY} : distribution ${fmtPct(focusCat.tx_distribution)} — sous l'objectif. Mobiliser les délégués commerciaux sur cette catégorie.`);
  if (g.tx_recouv < 50) recos.push('Plan de recouvrement ciblé sur les catégories à plus faible taux (voir section Paiement).');
  if (!recos.length) recos.push('Maintenir le rythme actuel et surveiller les indicateurs quotidiens.');

  return { facts, alerts: alerts.slice(0, 4), recos: recos.slice(0, 5) };
}

/* ─────────── HTML ─────────── */
const FONT = "'Segoe UI',Helvetica,Arial,sans-serif";
const C = {
  page: '#f1f6f3', dark: '#075e54', mid: '#128c7e', green: '#25d366', light: '#a8e6c3',
  soft: '#e7f7ee', softer: '#f6fbf8', border: '#d8e8de', text: '#1f2d27', muted: '#66786f',
  track: '#e3ece7', amber: '#d97706', amberSoft: '#fff6e5', red: '#c0392b', redSoft: '#fdecea', grey: '#9aa8a2',
};

function compactStyles(html) {
  const counts = new Map();
  html.replace(/ style="([^"]+)"/g, (m, st) => counts.set(st, (counts.get(st) || 0) + 1) && m);
  const map = new Map(); let css = ''; let i = 0;
  for (const [st, c] of counts) if (c >= 3 && st.length > 22) { const cl = `s${(i++).toString(36)}`; map.set(st, cl); css += `.${cl}{${st}}`; }
  const out = html.replace(/ style="([^"]+)"/g, (m, st) => (map.has(st) ? ` class="${map.get(st)}"` : m));
  return out.replace('</title>', `</title><style>${css}</style>`);
}

function buildTopReportHtml(data) {
  const g = data.global;
  const ins = buildInsights(data);
  const dateLabelRaw = toDay(data.today).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const dateLabel = dateLabelRaw.charAt(0).toUpperCase() + dateLabelRaw.slice(1);
  const generatedLabel = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Douala' });

  const cell = (o = {}) =>
    `padding:7px;font-size:${o.size || 11}px;text-align:${o.align || 'left'};` +
    `${o.bold ? 'font-weight:700;' : ''}${o.color ? `color:${o.color};` : ''}${o.bg ? `background:${o.bg};` : ''}`;
  const td = (v, o = {}) => `<td style="${cell(o)}">${v}</td>`;
  const headCell = (a) => `padding:9px 7px;background:${C.dark};color:#ffffff;font-size:10px;font-weight:600;text-align:${a};`;
  const tblStyle = `border-collapse:collapse;border:1px solid ${C.border};font-family:${FONT};color:${C.text};`;
  const zebra = (i) => (i % 2 ? C.softer : '#ffffff');
  const rateColor = (rate, target) => (rate >= target ? C.green : rate >= target - 20 ? C.amber : C.red);

  const tbl = (heads, body, foot = '') =>
    `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="${tblStyle}">
      <thead><tr>${heads.map(([h, a]) => `<th style="${headCell(a)}">${h}</th>`).join('')}</tr></thead>
      <tbody>${body}${foot}</tbody></table></td></tr>`;

  function progressBar(rate, color, h = 8) {
    const w = Math.round(Math.min(100, Math.max(0, Number(rate) || 0)));
    const left = w > 0 ? `<td width="${w}%" bgcolor="${color}" height="${h}" style="font-size:0;line-height:0;">&nbsp;</td>` : '';
    const right = w < 100 ? `<td width="${100 - w}%" bgcolor="${C.track}" height="${h}" style="font-size:0;line-height:0;">&nbsp;</td>` : '';
    return `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:5px;"><tr>${left}${right}</tr></table>`;
  }

  function sectionTitle(title, subtitle) {
    return `<tr><td style="padding:30px 28px 12px 28px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
        <td width="4" bgcolor="${C.green}" style="background:${C.green};">&nbsp;</td>
        <td style="padding-left:12px;font-family:${FONT};">
          <div style="font-size:16px;font-weight:700;color:${C.dark};">${esc(title)}</div>
          ${subtitle ? `<div style="font-size:11.5px;color:${C.muted};margin-top:2px;">${esc(subtitle)}</div>` : ''}
        </td></tr></table></td></tr>`;
  }

  function heroKpi(c) {
    return `<td width="25%" valign="top" style="padding:6px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border:1px solid ${C.border};border-top:4px solid ${c.color};">
        <tr><td style="padding:14px 16px;font-family:${FONT};">
          <div style="font-size:11.5px;color:${C.muted};font-weight:600;text-transform:uppercase;letter-spacing:.3px;">${esc(c.label)}</div>
          <div style="font-size:26px;font-weight:700;color:${C.dark};margin-top:6px;line-height:1.1;">${c.value}</div>
          <div style="font-size:11px;color:${C.text};margin-top:4px;">${c.sub || '&nbsp;'}</div>
          ${c.rate != null ? progressBar(c.rate, c.color, 8) : ''}
        </td></tr></table></td>`;
  }
  function heroRows(cards) {
    let h = '';
    for (let i = 0; i < cards.length; i += 4) {
      h += `<tr><td style="padding:0 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        ${cards.slice(i, i + 4).map(heroKpi).join('')}</tr></table></td></tr>`;
    }
    return h;
  }

  const insightBox = (title, items, color) => `<td width="33%" valign="top" style="padding:0 6px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};border-top:3px solid ${color};background:#ffffff;"><tr>
      <td style="padding:12px 14px;font-family:${FONT};font-size:11.5px;line-height:1.5;color:${C.text};">
      <div style="font-size:12.5px;font-weight:700;color:${C.dark};margin-bottom:8px;">${esc(title)}</div>
      ${items.map((t) => `<div style="margin-bottom:7px;">• ${t}</div>`).join('')}
    </td></tr></table></td>`;

  /* Cartes héros */
  const heroCards = [
    { label: 'Contacts WhatsApp validés', value: fmt(data.contacts.total_unique),
      sub: `Couverture ${fmtPct(data.contacts.couverture)} · cible ${fmt(data.contacts.cible)}`,
      rate: data.contacts.couverture, color: C.mid },
    { label: 'Factures générées', value: fmt(g.total), sub: `${money(g.montant)} · ${fmt(g.contrats)} contrats`, color: C.dark },
    { label: 'Factures distribuées', value: fmt(g.distribuees),
      sub: `${fmtPct(g.tx_distribution)} du total · ${money(g.montant_distribue)}`,
      rate: g.tx_distribution, color: rateColor(g.tx_distribution, data.target) },
    { label: 'Factures payées', value: fmt(g.payees_total),
      sub: `${money(g.montant_paye_total)} · recouvrement ${fmtPct(g.tx_recouv)}`,
      rate: g.tx_paiement, color: rateColor(g.tx_recouv, 60) },
  ];

  /* Objectif */
  function objectifBlock() {
    const o = data.objectif;
    const bg = o.enAvance ? C.green : C.amber;
    const rate = Math.min(100, g.tx_objectif_atteint);
    return `<tr><td style="padding:0 22px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.soft};border:1px solid ${C.border};">
        <tr><td style="padding:18px 20px;font-family:${FONT};">
          <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
            <td>
              <div style="font-size:12px;color:${C.muted};">Objectif de distribution</div>
              <div style="font-size:22px;font-weight:700;color:${C.dark};margin-top:2px;">${data.target} % des factures du cycle</div>
            </td>
            <td align="right">
              <div style="font-size:12px;color:${C.muted};">Actuel</div>
              <div style="font-size:28px;font-weight:700;color:${C.dark};">${fmtPct(g.tx_distribution)}</div>
            </td>
          </tr></table>
          ${progressBar(rate, bg, 12)}
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:10px;">
            <tr>
              ${o.ecartFactures > 0
                ? `<td valign="top" style="font-size:11.5px;color:${C.text};line-height:1.6;">
                    <b>${fmt(o.ecartFactures)}</b> factures restantes pour atteindre ${data.target} %<br/>
                    <b>${money(o.montantManquant)}</b> de montant additionnel<br/>
                    Rythme requis : <b>${fmt(o.rythmeRequisJour)}/j</b> · actuel : <b>${fmt(o.rythmeActuelJour)}/j</b> ${o.enAvance ? '<span style="color:' + C.green + ';font-weight:700;">▲ en avance</span>' : '<span style="color:' + C.red + ';font-weight:700;">▼ en retard</span>'}
                  </td>`
                : `<td valign="top" style="font-size:12px;color:${C.dark};font-weight:700;">✅ Objectif ${data.target} % atteint sur ce cycle.</td>`}
              <td align="right" valign="top" style="font-size:11px;color:${C.muted};">
                Jour <b>${data.cycleDay}</b>/${data.cycleLength} · ${data.daysRemaining} jour(s) restant(s)
              </td>
            </tr>
          </table>
        </td></tr>
      </table>
    </td></tr>`;
  }

  /* Non distribuées */
  const ACTIONS = {
    'Contact WhatsApp non valide': 'Collecte en agence ou via délégué commercial ; basculer SMS en attendant.',
    'En attente d\'envoi': 'Vérifier la file de traitement, relancer le batch d\'envoi.',
    'En cours de traitement': 'Surveiller l\'API Meta ; escalader si blocage > 24 h.',
    'En file d\'attente (limite Meta)': 'Réduire la cadence, étaler les envois sur la journée.',
    'Échec d\'envoi WhatsApp': 'Analyser la cause, corriger et re-tenter ; SMS/Email si échec persistant.',
    'Ignorée (règle métier)': 'Contrôler la justification ; aucune action si conforme.',
    'Autre': 'Investigation manuelle par le superviseur.',
  };
  function nonDistribBlock() {
    const nd = data.nonDistrib;
    if (!nd.total) return `<tr><td style="padding:0 28px;font-family:${FONT};font-size:12px;color:${C.muted};">Toutes les factures du cycle ont été distribuées.</td></tr>`;
    const body = nd.rows
      .map((r, i) => {
        const bg = zebra(i);
        const p = pct(r.nb, nd.total);
        return `<tr>${td(esc(r.reason), { bg, bold: true })}
          ${td(fmt(r.nb), { align: 'right', bg, bold: true, color: C.dark })}
          ${td(fmtPct(p), { align: 'right', bg })}
          ${td(money(r.montant), { align: 'right', bg })}
          ${td(`<span style="font-size:10.5px;">${esc(ACTIONS[r.reason] || ACTIONS['Autre'])}</span>`, { bg, color: C.muted })}</tr>`;
      })
      .join('');
    const foot = `<tr>${td('TOTAL NON DISTRIBUÉES', { bold: true, bg: C.redSoft, color: C.red })}
      ${td(fmt(nd.total), { align: 'right', bold: true, bg: C.redSoft, color: C.red })}
      ${td('100,0 %', { align: 'right', bold: true, bg: C.redSoft, color: C.red })}
      ${td(money(nd.montant), { align: 'right', bold: true, bg: C.redSoft, color: C.red })}
      ${td('', { bg: C.redSoft })}</tr>`;
    let html = tbl(
      [['Cause', 'left'], ['Factures', 'right'], ['% des non-dist.', 'right'], ['Montant', 'right'], ['Action recommandée', 'left']],
      body, foot
    );
    if (data.errorsDetail?.length) {
      const err = data.errorsDetail
        .map((e, i) => `<tr>${td(esc(e.err), { bg: zebra(i), size: 10 })}${td(fmt(e.nb), { align: 'right', bg: zebra(i), bold: true })}</tr>`)
        .join('');
      html += `<tr><td style="padding:12px 28px 0 28px;"></td></tr>` +
        tbl([['Détail des erreurs WhatsApp (Top 6)', 'left'], ['Occurrences', 'right']], err);
    }
    return html;
  }

  /* Paiement & Recouvrement */
  function paymentBlock() {
    const c = (l, v, s, color) => `<td width="25%" style="padding:0 6px 0 0;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};border-left:3px solid ${color};background:#ffffff;"><tr>
        <td style="padding:10px 12px;font-family:${FONT};">
          <div style="font-size:10.5px;color:${C.muted};">${esc(l)}</div>
          <div style="font-size:18px;font-weight:700;color:${C.dark};margin-top:3px;">${v}</div>
          <div style="font-size:10.5px;color:${C.muted};margin-top:2px;">${s || '&nbsp;'}</div>
        </td></tr></table></td>`;
    const strip = `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      ${c('Factures payées (total)', fmt(g.payees_total), `${fmtPct(g.tx_paiement)} des factures générées`, C.dark)}
      ${c('Payées parmi distribuées', fmt(g.payees_distribuees), `${fmtPct(g.tx_paiement_distribuees)} des distribuées`, C.green)}
      ${c('Taux de recouvrement global', fmtPct(g.tx_recouv), `Recouvrement distribuées : ${fmtPct(g.tx_recouv_distribue)}`, rateColor(g.tx_recouv, 60))}
      ${c('Délai moyen de paiement', g.pay_avg != null ? `${fmtDec(g.pay_avg)} j` : '—',
          `Médiane ${g.pay_med != null ? fmtDec(g.pay_med) + ' j' : '—'} · P90 ${g.pay_p90 != null ? fmtDec(g.pay_p90) + ' j' : '—'}`, C.mid)}
    </tr></table></td></tr>`;
    return strip;
  }

  /* Performance par catégorie */
  function catBlock() {
    const rows = data.byCat || [];
    if (!rows.length) return '';
    const body = rows.map((r, i) => {
      const bg = zebra(i);
      const isFocus = r.label.toUpperCase() === data.focusCategory;
      return `<tr>${td(esc(r.label) + (isFocus ? ' <span style="color:' + C.mid + ';font-size:10px;">★ focus</span>' : ''), { bg, bold: true })}
        ${td(fmt(r.total), { align: 'right', bg })}
        ${td(money(r.montant), { align: 'right', bg })}
        ${td(fmt(r.distribuees), { align: 'right', bg })}
        ${td(fmtPct(r.tx_distribution), { align: 'right', bg, color: rateColor(r.tx_distribution, data.target), bold: true })}
        ${td(money(r.montant_distribue), { align: 'right', bg })}
        ${td(fmt(r.payees_total), { align: 'right', bg })}
        ${td(fmtPct(r.tx_paiement), { align: 'right', bg })}
        ${td(fmtPct(r.tx_recouv), { align: 'right', bg, bold: true, color: rateColor(r.tx_recouv, 60) })}</tr>`;
    }).join('');
    const tot = sumRows(rows);
    const f = (v, a = 'right') => td(v, { align: a, bold: true, bg: C.soft, color: C.dark });
    const foot = `<tr>${f('TOTAL', 'left')}${f(fmt(tot.total))}${f(money(tot.montant))}${f(fmt(tot.distribuees))}${f(fmtPct(tot.tx_distribution))}${f(money(tot.montant_distribue))}${f(fmt(tot.payees_total))}${f(fmtPct(tot.tx_paiement))}${f(fmtPct(tot.tx_recouv))}</tr>`;
    return tbl([['Catégorie', 'left'], ['Factures', 'right'], ['Montant', 'right'], ['Distribuées', 'right'], ['% dist.', 'right'], ['Montant distribué', 'right'], ['Payées', 'right'], ['% paiement', 'right'], ['% recouvrement', 'right']], body, foot);
  }

  /* Focus CCOM par région */
  function focusBlock() {
    const rows = data.focusRegion || [];
    if (!rows.length) return `<tr><td style="padding:0 28px;font-family:${FONT};font-size:12px;color:${C.muted};">Aucune donnée ${data.focusCategory} sur la période.</td></tr>`;
    const body = rows.map((r, i) => {
      const bg = zebra(i);
      return `<tr>${td(esc(r.label), { bg, bold: true })}
        ${td(fmt(r.total), { align: 'right', bg })}
        ${td(money(r.montant), { align: 'right', bg })}
        ${td(fmt(r.distribuees), { align: 'right', bg })}
        ${td(fmtPct(r.tx_distribution), { align: 'right', bg, color: rateColor(r.tx_distribution, data.target), bold: true })}
        ${td(money(r.montant_distribue), { align: 'right', bg })}
        ${td(fmt(r.payees_total), { align: 'right', bg })}
        ${td(fmtPct(r.tx_recouv), { align: 'right', bg, bold: true, color: rateColor(r.tx_recouv, 60) })}</tr>`;
    }).join('');
    const tot = sumRows(rows);
    const f = (v, a = 'right') => td(v, { align: a, bold: true, bg: C.soft, color: C.dark });
    const foot = `<tr>${f('TOTAL ' + data.focusCategory, 'left')}${f(fmt(tot.total))}${f(money(tot.montant))}${f(fmt(tot.distribuees))}${f(fmtPct(tot.tx_distribution))}${f(money(tot.montant_distribue))}${f(fmt(tot.payees_total))}${f(fmtPct(tot.tx_recouv))}</tr>`;
    return tbl([['Région', 'left'], ['Factures', 'right'], ['Montant', 'right'], ['Distribuées', 'right'], ['% dist.', 'right'], ['Montant distribué', 'right'], ['Payées', 'right'], ['% recouvrement', 'right']], body, foot);
  }

  /* Régions */
  function regionsBlock() {
    const rows = data.byRegion || [];
    if (!rows.length) return '';
    const body = rows.map((r, i) => {
      const bg = zebra(i);
      return `<tr>${td(esc(r.label), { bg, bold: true })}
        ${td(fmt(r.total), { align: 'right', bg })}
        ${td(money(r.montant), { align: 'right', bg })}
        ${td(fmt(r.distribuees), { align: 'right', bg })}
        ${td(fmtPct(r.tx_distribution), { align: 'right', bg, color: rateColor(r.tx_distribution, data.target), bold: true })}
        ${td(fmtPct(r.tx_paiement), { align: 'right', bg })}
        ${td(fmtPct(r.tx_recouv), { align: 'right', bg, bold: true, color: rateColor(r.tx_recouv, 60) })}</tr>`;
    }).join('');
    const tot = sumRows(rows);
    const f = (v, a = 'right') => td(v, { align: a, bold: true, bg: C.soft, color: C.dark });
    const foot = `<tr>${f('TOTAL', 'left')}${f(fmt(tot.total))}${f(money(tot.montant))}${f(fmt(tot.distribuees))}${f(fmtPct(tot.tx_distribution))}${f(fmtPct(tot.tx_paiement))}${f(fmtPct(tot.tx_recouv))}</tr>`;
    return tbl([['Région', 'left'], ['Factures', 'right'], ['Montant', 'right'], ['Distribuées', 'right'], ['% dist.', 'right'], ['% paiement', 'right'], ['% recouvrement', 'right']], body, foot);
  }

  /* Évolution — cumul */
  function evolutionBlock() {
    const evo = data.evolution || [];
    if (!evo.length) return `<tr><td style="padding:0 28px;font-family:${FONT};font-size:12px;color:${C.muted};">Pas encore de données (début de cycle).</td></tr>`;
    const body = evo.map((e, i) => {
      const bg = zebra(i);
      return `<tr>${td(dm(e.jour), { bg, bold: true })}
        ${td(fmt(e.distribuees_jour), { align: 'right', bg })}
        ${td(fmt(e.cumul_factures), { align: 'right', bg })}
        ${td(fmtPct(e.taux_distribution_cumul), { align: 'right', bg, bold: true, color: rateColor(e.taux_distribution_cumul, data.target) })}
        ${td(money(e.montant_distribue_jour), { align: 'right', bg })}
        ${td(money(e.cumul_montant), { align: 'right', bg })}
        ${td(fmtPct(e.taux_montant_cumul), { align: 'right', bg })}
        ${td(fmt(e.payees_jour), { align: 'right', bg })}
        ${td(fmt(e.cumul_payees), { align: 'right', bg })}
        ${td(fmtPct(e.taux_paiement_cumul), { align: 'right', bg })}
        ${td(fmtPct(e.taux_recouv_cumul), { align: 'right', bg, bold: true, color: rateColor(e.taux_recouv_cumul, 60) })}</tr>`;
    }).join('');
    return tbl(
      [['Jour', 'left'], ['Distrib. jour', 'right'], ['Cumul distrib.', 'right'], ['% cumul / total', 'right'],
       ['Montant distrib. jour', 'right'], ['Montant cumul', 'right'], ['% montant cumul', 'right'],
       ['Payées jour', 'right'], ['Cumul payées', 'right'], ['% paiement cumul', 'right'], ['% recouv. cumul', 'right']],
      body
    );
  }

  /* Recommandations */
  function recoBlock() {
    const items = ins.recos.map((r, i) => `<tr><td width="30" valign="top" style="padding:8px 0;font-family:${FONT};">
      <div style="width:24px;height:24px;line-height:24px;text-align:center;background:${C.dark};color:#fff;font-weight:700;font-size:11px;">${i + 1}</div>
    </td><td style="padding:8px 0 8px 10px;font-family:${FONT};font-size:12px;color:${C.text};line-height:1.5;">${r}</td></tr>`).join('');
    return `<tr><td style="padding:0 28px;"><table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.softer};border:1px solid ${C.border};"><tr>
      <td style="padding:14px 20px;"><table width="100%" cellpadding="0" cellspacing="0" border="0">${items}</table></td>
    </tr></table></td></tr>`;
  }

  /* Glossaire court */
  function miniGlossary() {
    const items = [
      ['Taux de distribution', `Factures dont le message est accepté par WhatsApp (sent, delivered ou read) ÷ factures générées. Objectif : ${data.target} %.`],
      ['Taux de paiement', 'Factures ayant un paiement enregistré ÷ factures générées.'],
      ['Taux de recouvrement', 'Montant effectivement encaissé ÷ montant total facturé sur le cycle.'],
      ['% vs objectif', 'Taux de distribution actuel ÷ objectif. Vert = tenu, orange = proche, rouge = loin.'],
    ];
    const body = items.map(([t, d], i) => `<tr>
      <td width="30%" style="${cell({ bg: zebra(i), bold: true, color: C.dark })}">${esc(t)}</td>
      <td style="${cell({ bg: zebra(i), size: 10.5 })}">${esc(d)}</td>
    </tr>`).join('');
    return tbl([['Indicateur', 'left'], ['Définition & calcul', 'left']], body);
  }

  function signatureBlock() {
    return `<tr><td style="padding:26px 28px 0 28px;">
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
        </td></tr></table>
    </td></tr>`;
  }

  let n = 0;
  const S = (t, s) => sectionTitle(`${++n}. ${t}`, s);
  const cycleLabel = `Cycle ${data.cycle}/${data.annee} · du ${dmUtc(data.cycleStart)} au ${dmUtc(data.cycleEnd)} · J${data.cycleDay}/${data.cycleLength}`;
  const finalBadge = data.isFinal
    ? `<div style="margin-top:8px;"><span style="display:inline-block;background:${C.green};color:${C.dark};font-size:11px;font-weight:700;padding:3px 10px;">RAPPORT FINAL · CLÔTURE DU CYCLE</span></div>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="fr"><head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${data.isFinal ? 'Rapport final — ' : ''}Rapport Top Management — Cycle ${data.cycle}/${data.annee}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;">Distribution ${fmtPct(g.tx_distribution)} · Recouvrement ${fmtPct(g.tx_recouv)} · Cycle ${data.cycle}/${data.annee}</div>
<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
<tr><td align="center" style="padding:20px 8px;">
<table width="900" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:900px;max-width:900px;background:#ffffff;border:1px solid ${C.border};">
  <tr><td bgcolor="${C.dark}" style="background:${C.dark};padding:28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle" style="font-family:${FONT};">
        <div style="font-size:12px;color:#b9e8cf;">SOCADEL · Direction Générale & Commerciale</div>
        <div style="font-size:25px;font-weight:700;color:#ffffff;margin-top:6px;">Rapport de pilotage — Distribution & Recouvrement</div>
        <div style="font-size:12px;color:#d6f3e3;margin-top:4px;">${esc(cycleLabel)}</div>
      </td>
      <td valign="middle" align="right" style="font-family:${FONT};">
        <div style="font-size:11px;color:#b9e8cf;">Situation au</div>
        <div style="font-size:15px;font-weight:600;color:#ffffff;margin-top:4px;">${esc(dateLabel)}</div>
        ${finalBadge}
      </td></tr></table>
  </td></tr>
  <tr><td bgcolor="${C.green}" style="background:${C.green};height:4px;font-size:0;line-height:0;">&nbsp;</td></tr>

  ${S('Synthèse exécutive', 'Indicateurs clés et actions prioritaires')}
  ${heroRows(heroCards)}
  <tr><td style="padding:6px 22px 0 22px;" colspan="4"></td></tr>
  <tr><td style="padding:14px 22px;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${insightBox('Faits marquants', ins.facts, C.green)}
    ${insightBox('Points d\'attention', ins.alerts, C.amber)}
    ${insightBox('Actions recommandées', ins.recos, C.dark)}
  </tr></table></td></tr>

  ${S('Progression vers l\'objectif ' + data.target + ' %', 'Où en sommes-nous et quelle cadence tenir ?')}
  ${objectifBlock()}

  ${S('Factures non distribuées', 'Causes, montants et actions correctives')}
  ${nonDistribBlock()}

  ${S('Paiement & recouvrement', 'Taux de paiement et de recouvrement, contrepartie de la distribution')}
  ${paymentBlock()}

  ${S('Performance par catégorie de client', 'BT · CCOM · GC · MT et toutes catégories présentes')}
  ${catBlock()}

  ${S(`Focus ${data.focusCategory} par région`, `Indicateurs restreints à la catégorie ${data.focusCategory}`)}
  ${focusBlock()}

  ${S('Performance par région', 'Distribution, paiement et recouvrement régionaux')}
  ${regionsBlock()}

  ${S('Évolution journalière', 'Cumul de distribution et de paiement vs objectif ' + data.target + ' %')}
  ${evolutionBlock()}

  ${S('Recommandations prioritaires', 'Feuille de route pour la Direction')}
  ${recoBlock()}
  <tr><td style="padding:18px 0 0 0;"></td></tr>
  ${miniGlossary()}

  ${signatureBlock()}

  <tr><td style="padding:30px 28px 24px 28px;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${C.border};"><tr><td style="padding-top:12px;font-family:${FONT};font-size:10px;line-height:1.6;color:#8a9a92;">
      Rapport automatique généré le ${esc(generatedLabel)} (heure de Douala) · périmètre : factures du cycle ${data.cycle}/${data.annee}.<br/>
      Règle métier : un message WhatsApp au statut <b>sent</b> est considéré comme <b>distribué</b>. Détails par catégorie et par région en pièces jointes.
    </td></tr></table>
  </td></tr>
</table></td></tr></table>
</body></html>`;

  return compactStyles(html.replace(/>\s+</g, '><').replace(/\n\s*/g, ''));
}

/* ─────────── CSV ─────────── */
function toCsv(headers, rows) {
  const e = (v) => {
    const s = v == null ? '' : v instanceof Date ? ymd(v) : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\uFEFF' + [headers.map(e).join(';'), ...rows.map((r) => r.map(e).join(';'))].join('\n');
}
function buildCategoriesCsv(data) {
  const h = ['Catégorie', 'Factures', 'Montant', 'Distribuées', '% distribution', 'Montant distribué', '% montant dist.',
    'Payées', 'Montant payé', '% paiement', '% recouvrement'];
  return toCsv(h, (data.byCat || []).map((r) => [r.label, r.total, r.montant, r.distribuees, r.tx_distribution,
    r.montant_distribue, r.tx_distribution_montant, r.payees_total, r.montant_paye_total, r.tx_paiement, r.tx_recouv]));
}
function buildRegionsCsv(data) {
  const h = ['Région', 'Factures', 'Montant', 'Distribuées', '% distribution', 'Montant distribué',
    'Payées', 'Montant payé', '% paiement', '% recouvrement'];
  return toCsv(h, (data.byRegion || []).map((r) => [r.label, r.total, r.montant, r.distribuees, r.tx_distribution,
    r.montant_distribue, r.payees_total, r.montant_paye_total, r.tx_paiement, r.tx_recouv]));
}
function buildNonDistribCsv(data) {
  const h = ['Cause', 'Factures', '% des non-distribuées', 'Montant'];
  const tot = data.nonDistrib.total || 1;
  return toCsv(h, (data.nonDistrib.rows || []).map((r) => [r.reason, r.nb, pct(r.nb, tot), r.montant]));
}

/* ─────────── Email ─────────── */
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

async function sendTopReportEmail({ to, cc, final = false } = {}) {
  const recipients =
    to ||
    process.env.SOCADEL_TOP_REPORT_EMAIL_TO ||
    process.env.SOCADEL_INVOICE_REPORT_EMAIL_TO ||
    process.env.REPORT_EMAIL_TO ||
    'patrick.tondjou@camlight.cm';

  const data = await buildTopReportData({ final });
  const html = buildTopReportHtml(data);
  const csvCat = buildCategoriesCsv(data);
  const csvReg = buildRegionsCsv(data);
  const csvND = buildNonDistribCsv(data);
  const day = ymd(data.today);

  try { fs.writeFileSync('/tmp/socadel-top-report.html', html, 'utf8'); }
  catch (err) { logger.warn(`[SOCADEL-TOP] écriture /tmp: ${err.message}`); }

  const g = data.global;
  const subject = final
    ? `Socadel — RAPPORT TOP MANAGEMENT FINAL · Cycle ${data.cycle}/${data.annee} — ${day}`
    : `Socadel — Rapport Top Management · Cycle ${data.cycle}/${data.annee} — ${day}`;
  const text =
    `RAPPORT TOP MANAGEMENT — Cycle ${data.cycle}/${data.annee} — ${day}\n` +
    `Contacts WhatsApp validés : ${data.contacts.total_unique} (${data.contacts.couverture} %)\n` +
    `Factures générées : ${g.total} — ${g.montant} FCFA\n` +
    `Factures distribuées : ${g.distribuees} (${g.tx_distribution} %) — ${g.montant_distribue} FCFA\n` +
    `Objectif ${data.target} % : ${data.objectif.ecartFactures > 0 ? data.objectif.ecartFactures + ' factures restantes' : 'atteint'}\n` +
    `Factures payées : ${g.payees_total} — ${g.montant_paye_total} FCFA (paiement ${g.tx_paiement} %, recouvrement ${g.tx_recouv} %)\n` +
    `\n--\nPatrick Tondjou Dontegho\nAssistant Analyse des données\nSDFACT\npatrick.tondjou@camlight.cm | +237 690 06 27 37\n`;

  const transporter = buildTransporter();
  if (!transporter) throw new Error('Aucun transporter SMTP disponible');
  const from = process.env.REPORT_EMAIL_FROM || process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;

  if (typeof transporter.verify === 'function') {
    try { await withTimeout(transporter.verify(), 15000, 'smtp.verify'); }
    catch (err) { logger.warn(`[SOCADEL-TOP] SMTP verify: ${err.message}`); }
  }

  const info = await withTimeout(
    transporter.sendMail({
      from,
      to: recipients,
      cc: cc || process.env.SOCADEL_TOP_REPORT_EMAIL_CC || process.env.SOCADEL_INVOICE_REPORT_EMAIL_CC || undefined,
      subject, html, text,
      attachments: [
        { filename: `socadel-top-categories-${day}.csv`, content: Buffer.from(csvCat, 'utf8'), contentType: 'text/csv; charset=utf-8' },
        { filename: `socadel-top-regions-${day}.csv`, content: Buffer.from(csvReg, 'utf8'), contentType: 'text/csv; charset=utf-8' },
        { filename: `socadel-top-non-distribuees-${day}.csv`, content: Buffer.from(csvND, 'utf8'), contentType: 'text/csv; charset=utf-8' },
      ],
    }), 120000, 'sendMail'
  );
  logger.info(`[SOCADEL-TOP] Email OK id=${info.messageId}`);
  return { success: true, final, to: recipients, date: day, period: data.period, messageId: info.messageId };
}

module.exports = {
  buildTopReportData,
  buildTopReportHtml,
  buildCategoriesCsv,
  buildRegionsCsv,
  buildNonDistribCsv,
  sendTopReportEmail,
  enrich,
};
