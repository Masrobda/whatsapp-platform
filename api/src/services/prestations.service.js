'use strict';
/**
 * Module Suivi des Prestations — logique métier
 * Emplacement : api/src/services/prestations.service.js
 */
const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const { query, getClient } = require('../config/database');
const logger = require('../utils/logger');
const { generateInvoicePDF, generateReportPDF } = require('./prestations.pdf');
const notify = require('./prestations.notify');
const mail = require('./prestations.email');
const emailService = require('./email.service');

// ───────────────────────── Constantes ─────────────────────────
const STATUSES = ['commande', 'bc_sorti', 'en_cours', 'pv_sorti', 'paye'];
const SERVICE_TYPES = ['campagne_whatsapp', 'chatbot_whatsapp', 'distribution_factures',
  'paiement_whatsapp', 'application_sur_mesure', 'collecte_contacts'];
const MEDIA = process.env.MEDIA_PATH || '/var/www/numericexport/media';


// Filtres autorisés (liste blanche) par type de prestation
const FILTERS = {
  distribution_factures: ['region', 'division', 'agence', 'categorie', 'mrc'],
  collecte_contacts: ['region', 'division', 'agence', 'categorie', 'collected_by_type'],
  chatbot_whatsapp: ['bot_number', 'language'],
};

const ORDER_COLS = `o.id, o.reference, o.client_id, o.account_ids, o.title, o.description,
  o.period_start::text AS period_start, o.period_end::text AS period_end, o.status, o.payment_status,
  o.bc_number, o.bc_date::text AS bc_date, o.pv_number, o.pv_date::text AS pv_date, o.vat_rate,
  o.total_ht, o.total_tva, o.total_ttc, o.amount_paid, o.billing_mode, o.delivery_mode, o.scheduled_at,
  o.source, o.notes, o.created_at, o.updated_at, o.status_changed_at`;

const LINE_COLS = `id, order_id, service_type, label, description, unit_label, unit_price_ht,
  quantity_planned, quantity_done, quantity_failed, billing_basis, tracking_mode, source_filters,
  period_start::text AS period_start, period_end::text AS period_end, metrics, amount_ht,
  last_synced_at, sort_order`;

const ORDER_PATCH = ['title', 'description', 'period_start', 'period_end', 'vat_rate', 'billing_mode',
  'delivery_mode', 'scheduled_at', 'notes', 'account_ids', 'bc_number', 'bc_date', 'pv_number', 'pv_date'];
const LINE_PATCH = ['label', 'description', 'unit_label', 'unit_price_ht', 'quantity_planned', 'quantity_done',
  'quantity_failed', 'billing_basis', 'tracking_mode', 'source_filters', 'period_start', 'period_end', 'sort_order'];

// ───────────────────────── Utilitaires ─────────────────────────
const httpErr = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => Number(v) || 0;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const addDays = (s, n) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const nowDouala = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Douala' }));
const scopeIds = (o) => [...new Set([o.client_id, ...(o.account_ids || [])])];

async function tx(fn) {
  const c = await getClient();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

async function patchRow(db, table, id, patch, allowed) {
  const keys = Object.keys(patch || {}).filter((k) => allowed.includes(k) && patch[k] !== undefined);
  if (!keys.length) return false;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  const vals = keys.map((k) => (k === 'source_filters' ? JSON.stringify(patch[k] || {}) : (patch[k] === '' ? null : patch[k])));
  await db.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1`, [id, ...vals]);
  return true;
}

function filterSql(filters, allowed, params) {
  let sql = '';
  for (const k of allowed) {
    if (filters && filters[k]) { params.push(filters[k]); sql += ` AND ${k} = $${params.length}`; }
  }
  return sql;
}

// ───────────────────────── Calcul des métriques (suivi automatique) ─────────────────────────
async function computeMetrics(db, line, order) {
  const ids = scopeIds(order);
  const from = line.period_start || order.period_start;
  const to = line.period_end || order.period_end;
  const filters = line.source_filters || {};

  switch (line.service_type) {
    case 'campagne_whatsapp': {
      const { rows: [r] } = await db.query(
        `SELECT COUNT(*) AS campaigns, COALESCE(SUM(total_contacts),0) AS planned,
                COALESCE(SUM(sent_count),0) AS sent, COALESCE(SUM(delivered_count),0) AS delivered,
                COALESCE(SUM(read_count),0) AS read, COALESCE(SUM(failed_count),0) AS failed,
                COALESCE(SUM(actual_cost),0) AS cost
           FROM campaigns
          WHERE client_id = ANY($1::uuid[]) AND status NOT IN ('draft','cancelled')
            AND COALESCE(started_at, scheduled_at, created_at) >= $2::date
            AND COALESCE(started_at, scheduled_at, created_at) <  ($3::date + 1)`, [ids, from, to]);
      return { done: num(r.sent), failed: num(r.failed), planned: num(r.planned),
        metrics: { campaigns: num(r.campaigns), delivered: num(r.delivered), read: num(r.read),
          delivery_rate: pct(num(r.delivered), num(r.sent)), read_rate: pct(num(r.read), num(r.sent)) } };
    }
    case 'distribution_factures': {
      const params = [from, to];
      const extra = filterSql(filters, FILTERS.distribution_factures, params);
      const { rows: [r] } = await db.query(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE whatsapp_status IN ('sent','delivered','read')) AS sent,
                COUNT(*) FILTER (WHERE whatsapp_status IN ('delivered','read')) AS delivered,
                COUNT(*) FILTER (WHERE whatsapp_status = 'read') AS read,
                COUNT(*) FILTER (WHERE whatsapp_status = 'failed') AS failed
           FROM mysql_invoices_all
          WHERE COALESCE(whatsapp_sent_at, imported_at) >= $1::date
            AND COALESCE(whatsapp_sent_at, imported_at) <  ($2::date + 1)${extra}`, params);
      return { done: num(r.sent), failed: num(r.failed), planned: num(r.total),
        metrics: { total: num(r.total), delivered: num(r.delivered), read: num(r.read),
          delivery_rate: pct(num(r.delivered), num(r.sent)), read_rate: pct(num(r.read), num(r.sent)) } };
    }
    case 'chatbot_whatsapp': {
      // bot_conversations = 1 ligne par numéro (phone unique) : on compte les conversations actives de la période
      const params = [from, to];
      const extra = filterSql(filters, FILTERS.chatbot_whatsapp, params);
      const { rows: [r] } = await db.query(
        `SELECT COUNT(*) FILTER (WHERE last_message_at >= $1::date AND last_message_at < ($2::date + 1)) AS active,
                COUNT(*) FILTER (WHERE created_at >= $1::date AND created_at < ($2::date + 1)) AS new_conv,
                COUNT(*) FILTER (WHERE closed_at >= $1::date AND closed_at < ($2::date + 1)) AS closed,
                COALESCE(SUM(invoice_attempts) FILTER (WHERE last_message_at >= $1::date AND last_message_at < ($2::date + 1)), 0) AS invoice_attempts
           FROM bot_conversations
          WHERE ((last_message_at >= $1::date AND last_message_at < ($2::date + 1))
              OR (closed_at >= $1::date AND closed_at < ($2::date + 1)))${extra}`, params);
      return { done: num(r.active), failed: 0, planned: null,
        metrics: { active: num(r.active), new_conv: num(r.new_conv), closed: num(r.closed), invoice_attempts: num(r.invoice_attempts) } };
    }
    case 'paiement_whatsapp': {
      const { rows } = await db.query(
        `SELECT COALESCE(metadata->>'method','inconnu') AS method, COUNT(*) AS clicks,
                COUNT(DISTINCT metadata->>'contrat') AS contracts
           FROM bot_link_clicks
          WHERE type = 'pay' AND clicked_at >= $1::date AND clicked_at < ($2::date + 1)
          GROUP BY 1`, [from, to]);
      const total = rows.reduce((s, r) => s + num(r.clicks), 0);
      const by_method = Object.fromEntries(rows.map((r) => [r.method, num(r.clicks)]));
      const contracts = rows.reduce((s, r) => s + num(r.contracts), 0);
      return { done: total, failed: 0, planned: null, metrics: { clicks: total, contracts, by_method } };
    }
    case 'collecte_contacts': {
      const params = [from, to];
      const extra = filterSql(filters, FILTERS.collecte_contacts, params);
      const { rows: [r] } = await db.query(
        `SELECT COUNT(*) FILTER (WHERE check_status = 'OK') AS collected,
                COUNT(*) FILTER (WHERE api_status = 'OK') AS api_ok,
                COUNT(*) FILTER (WHERE activated_at IS NOT NULL) AS activated
           FROM socadel_contacts
          WHERE COALESCE(check_date, updated_at) >= $1::date
            AND COALESCE(check_date, updated_at) <  ($2::date + 1)${extra}`, params);
      return { done: num(r.collected), failed: 0, planned: null,
        metrics: { collected: num(r.collected), api_ok: num(r.api_ok), activated: num(r.activated) } };
    }
    default:
      return null; // application_sur_mesure → suivi manuel
  }
}

const lineAmount = (l, planned, done) =>
  r2((l.billing_basis === 'planned' ? num(planned) : num(done)) * num(l.unit_price_ht));

async function syncLine(db, line, order) {
  if (line.tracking_mode !== 'auto') return line;
  const m = await computeMetrics(db, line, order);
  if (!m) return line;
  const planned = m.planned != null ? m.planned : num(line.quantity_planned);
  const { rows: [u] } = await db.query(
    `UPDATE prestation_lines
        SET quantity_done = $2, quantity_failed = $3, quantity_planned = $4,
            metrics = $5, amount_ht = $6, last_synced_at = now()
      WHERE id = $1 RETURNING ${LINE_COLS}`,
    [line.id, m.done, m.failed, planned, JSON.stringify(m.metrics), lineAmount(line, planned, m.done)]);
  return u;
}

async function recalcOrder(db, orderId) {
  const { rows: [t] } = await db.query(`SELECT COALESCE(SUM(amount_ht),0) AS ht FROM prestation_lines WHERE order_id = $1`, [orderId]);
  const { rows: [p] } = await db.query(`SELECT COALESCE(SUM(amount),0) AS paid FROM prestation_payments WHERE order_id = $1`, [orderId]);
  const { rows: [o] } = await db.query(`SELECT vat_rate FROM prestation_orders WHERE id = $1`, [orderId]);
  const ht = r2(t.ht); const tva = r2((ht * num(o.vat_rate)) / 100); const ttc = r2(ht + tva); const paid = r2(p.paid);
  const ps = paid <= 0 ? 'non_paye' : (ttc > 0 && paid >= ttc - 0.01 ? 'paye' : 'partiel');
  await db.query(
    `UPDATE prestation_orders SET total_ht=$2, total_tva=$3, total_ttc=$4, amount_paid=$5, payment_status=$6 WHERE id=$1`,
    [orderId, ht, tva, ttc, paid, ps]);
  return { ht, tva, ttc, paid, payment_status: ps };
}

async function syncOrderDb(db, orderId) {
  const { rows: [order] } = await db.query(`SELECT ${ORDER_COLS} FROM prestation_orders o WHERE o.id = $1`, [orderId]);
  if (!order) throw httpErr(404, 'ORDER_NOT_FOUND', 'Commande introuvable');
  const { rows: lines } = await db.query(
    `SELECT ${LINE_COLS} FROM prestation_lines
      WHERE order_id = $1 AND tracking_mode = 'auto'
        AND NOT EXISTS (SELECT 1 FROM prestation_invoice_lines il WHERE il.line_id = prestation_lines.id)`, [orderId]);
  for (const l of lines) await syncLine(db, l, order);
  return recalcOrder(db, orderId);
}
const syncOrder = (orderId) => tx((db) => syncOrderDb(db, orderId));

// ───────────────────────── Commandes ─────────────────────────
async function insertLine(db, orderId, l, idx = 0) {
  if (!SERVICE_TYPES.includes(l.service_type)) throw httpErr(400, 'VALIDATION', `Type de prestation invalide : ${l.service_type}`);
  const mode = l.tracking_mode || (l.service_type === 'application_sur_mesure' ? 'manual' : 'auto');
  const basis = l.billing_basis || 'done';
  const amount = lineAmount({ billing_basis: basis, unit_price_ht: l.unit_price_ht }, l.quantity_planned, l.quantity_done);
  const { rows: [row] } = await db.query(
    `INSERT INTO prestation_lines (order_id, service_type, label, description, unit_label, unit_price_ht,
        quantity_planned, quantity_done, billing_basis, tracking_mode, source_filters, period_start, period_end, amount_ht, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${LINE_COLS}`,
    [orderId, l.service_type, l.label || l.service_type, l.description || null, l.unit_label || 'unité',
      num(l.unit_price_ht), num(l.quantity_planned), num(l.quantity_done), basis, mode,
      JSON.stringify(l.source_filters || {}), l.period_start || null, l.period_end || null, amount, l.sort_order ?? idx]);
  return row;
}

async function logStatus(db, orderId, from, to, note, userId) {
  await db.query(
    `INSERT INTO prestation_status_history (order_id, from_status, to_status, note, changed_by) VALUES ($1,$2,$3,$4,$5)`,
    [orderId, from, to, note || null, userId || null]);
}

async function createOrder(data, userId) {
  if (!data.client_id || !data.period_start || !data.period_end) {
    throw httpErr(400, 'VALIDATION', 'client_id, period_start et period_end sont requis');
  }
  const id = await tx(async (db) => {
    const title = data.title || `Prestations ${data.period_start} au ${data.period_end}`;
    const { rows: [o] } = await db.query(
      `INSERT INTO prestation_orders (client_id, account_ids, title, description, period_start, period_end, vat_rate,
          billing_mode, delivery_mode, scheduled_at, source, notes, bc_number, bc_date, created_by)
       VALUES ($1,$2::uuid[],$3,$4,$5,$6,COALESCE($7,19.25),COALESCE($8,'combined'),COALESCE($9,'manual'),$10,
               COALESCE($11,'manual'),$12,$13,$14,$15) RETURNING id`,
      [data.client_id, data.account_ids || [], title, data.description || null, data.period_start, data.period_end,
        data.vat_rate ?? null, data.billing_mode || null, data.delivery_mode || null, data.scheduled_at || null,
        data.source || null, data.notes || null, data.bc_number || null, data.bc_date || null, userId || null]);
    let i = 0;
    for (const l of data.lines || []) await insertLine(db, o.id, l, i++);
    await logStatus(db, o.id, null, 'commande', 'Commande créée', userId);
    await syncOrderDb(db, o.id);
    return o.id;
  });
  return getOrder(id);
}

async function getOrder(id, db = { query }) {
  const { rows: [order] } = await db.query(
    `SELECT ${ORDER_COLS}, c.company_name, c.email AS client_email, c.phone AS client_phone,
            c.address, c.city, c.country, c.tax_id
       FROM prestation_orders o JOIN clients c ON c.id = o.client_id WHERE o.id = $1`, [id]);
  if (!order) throw httpErr(404, 'ORDER_NOT_FOUND', 'Commande introuvable');
  const [lines, payments, documents, invoices, history, accounts] = await Promise.all([
    db.query(`SELECT ${LINE_COLS} FROM prestation_lines WHERE order_id = $1 ORDER BY sort_order, created_at`, [id]),
    db.query(`SELECT id, invoice_id, paid_at::text AS paid_at, method, reference, amount, notes FROM prestation_payments WHERE order_id = $1 ORDER BY paid_at, created_at`, [id]),
    db.query(`SELECT id, doc_type, file_name, file_path, created_at FROM prestation_documents WHERE order_id = $1 ORDER BY created_at DESC`, [id]),
    db.query(`SELECT id, invoice_number, kind, status, subtotal, vat_amount, total_amount, amount_paid,
                     issue_date::text AS issue_date, due_date::text AS due_date, pdf_path, sent_at
                FROM prestation_invoices WHERE order_id = $1 ORDER BY created_at DESC`, [id]),
    db.query(`SELECT from_status, to_status, note, changed_at FROM prestation_status_history WHERE order_id = $1 ORDER BY changed_at DESC`, [id]),
    db.query(`SELECT id, company_name FROM clients WHERE id = ANY($1::uuid[])`, [scopeIds(order)]),
  ]);
  const invoicedIds = new Set((await db.query(
    `SELECT il.line_id FROM prestation_invoice_lines il JOIN prestation_invoices i ON i.id = il.invoice_id WHERE i.order_id = $1`, [id])).rows.map((r) => r.line_id));
  return { ...order, lines: lines.rows.map((l) => ({ ...l, invoiced: invoicedIds.has(l.id) })),
    payments: payments.rows, documents: documents.rows, invoices: invoices.rows, history: history.rows, accounts: accounts.rows };
}

function buildWhere(f = {}) {
  const w = []; const p = [];
  const add = (fn, v) => { p.push(v); w.push(fn(`$${p.length}`)); };
  if (f.client_id) add((n) => `(o.client_id = ${n}::uuid OR ${n}::uuid = ANY(o.account_ids))`, f.client_id);
  if (f.status) add((n) => `o.status = ${n}`, f.status);
  if (f.payment_status) add((n) => `o.payment_status = ${n}`, f.payment_status);
  if (f.unpaid === '1' || f.unpaid === true) w.push(`o.payment_status <> 'paye'`);
  if (f.service_type) add((n) => `EXISTS (SELECT 1 FROM prestation_lines l WHERE l.order_id = o.id AND l.service_type = ${n})`, f.service_type);
  if (f.start_date) add((n) => `o.period_end >= ${n}::date`, f.start_date);
  if (f.end_date) add((n) => `o.period_start <= ${n}::date`, f.end_date);
  if (f.pv_from) add((n) => `o.pv_date >= ${n}::date`, f.pv_from);
  if (f.pv_to) add((n) => `o.pv_date <= ${n}::date`, f.pv_to);
  if (f.search) add((n) => `(o.reference ILIKE ${n} OR o.title ILIKE ${n} OR c.company_name ILIKE ${n} OR o.bc_number ILIKE ${n} OR o.pv_number ILIKE ${n})`, `%${f.search}%`);
  return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', params: p };
}

const LIST_SQL = `SELECT ${ORDER_COLS}, c.company_name,
    (SELECT COALESCE(array_agg(DISTINCT l.service_type), '{}') FROM prestation_lines l WHERE l.order_id = o.id) AS services
  FROM prestation_orders o JOIN clients c ON c.id = o.client_id`;

async function listOrders(f = {}) {
  const page = Math.max(1, parseInt(f.page, 10) || 1);
  const limit = Math.min(500, parseInt(f.limit, 10) || 20);
  const { where, params } = buildWhere(f);
  const total = num((await query(
    `SELECT COUNT(*) FROM prestation_orders o JOIN clients c ON c.id = o.client_id ${where}`, params)).rows[0].count);
  const { rows } = await query(
    `${LIST_SQL} ${where} ORDER BY o.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit]);
  return { orders: rows, pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } };
}

async function updateOrder(id, patch) {
  await tx(async (db) => {
    await patchRow(db, 'prestation_orders', id, patch, ORDER_PATCH);
    if (['vat_rate', 'period_start', 'period_end', 'account_ids'].some((k) => patch[k] !== undefined)) await syncOrderDb(db, id);
    else await recalcOrder(db, id);
  });
  return getOrder(id);
}

async function addLine(orderId, l) {
  await tx(async (db) => {
    const { rows: [{ n }] } = await db.query(`SELECT COUNT(*)::int AS n FROM prestation_lines WHERE order_id = $1`, [orderId]);
    await insertLine(db, orderId, l, n);
    await syncOrderDb(db, orderId);
  });
  return getOrder(orderId);
}

async function updateLine(lineId, patch) {
  const orderId = await tx(async (db) => {
    const { rows: [cur] } = await db.query(`SELECT order_id FROM prestation_lines WHERE id = $1`, [lineId]);
    if (!cur) throw httpErr(404, 'LINE_NOT_FOUND', 'Ligne introuvable');
    const inv = await db.query(`SELECT 1 FROM prestation_invoice_lines WHERE line_id = $1`, [lineId]);
    if (inv.rowCount) throw httpErr(400, 'LINE_INVOICED', 'Prestation déjà facturée : modification impossible');
    await patchRow(db, 'prestation_lines', lineId, patch, LINE_PATCH);
    const { rows: [l] } = await db.query(`SELECT ${LINE_COLS} FROM prestation_lines WHERE id = $1`, [lineId]);
    if (l.tracking_mode === 'manual') {
      await db.query(`UPDATE prestation_lines SET amount_ht = $2 WHERE id = $1`, [lineId, lineAmount(l, l.quantity_planned, l.quantity_done)]);
    }
    await syncOrderDb(db, cur.order_id);
    return cur.order_id;
  });
  return getOrder(orderId);
}

async function removeLine(lineId) {
  const orderId = await tx(async (db) => {
    const { rows: [cur] } = await db.query(`SELECT order_id FROM prestation_lines WHERE id = $1`, [lineId]);
    if (!cur) throw httpErr(404, 'LINE_NOT_FOUND', 'Ligne introuvable');
    const inv = await db.query(`SELECT 1 FROM prestation_invoice_lines WHERE line_id = $1`, [lineId]);
    if (inv.rowCount) throw httpErr(400, 'LINE_INVOICED', 'Prestation déjà facturée : suppression impossible');
    await db.query(`DELETE FROM prestation_lines WHERE id = $1`, [lineId]);
    await recalcOrder(db, cur.order_id);
    return cur.order_id;
  });
  return getOrder(orderId);
}

// ───────────────────────── Workflow (5 statuts séquentiels) ─────────────────────────
async function changeStatus(id, to, userId, p = {}) {
  await tx(async (db) => {
    const { rows: [o] } = await db.query(`SELECT * FROM prestation_orders WHERE id = $1 FOR UPDATE`, [id]);
    if (!o) throw httpErr(404, 'ORDER_NOT_FOUND', 'Commande introuvable');
    const from = STATUSES.indexOf(o.status); const target = STATUSES.indexOf(to);
    if (target < 0) throw httpErr(400, 'VALIDATION', 'Statut inconnu');
    if (target !== from + 1 && !(p.force && target < from)) {
      throw httpErr(400, 'INVALID_TRANSITION', 'Les statuts sont séquentiels : étape suivante uniquement');
    }
    const patch = {};
    if (to === 'bc_sorti') {
      patch.bc_number = p.bc_number || o.bc_number;
      patch.bc_date = p.bc_date || ymd(o.bc_date) || ymd(new Date());
      if (!patch.bc_number) throw httpErr(400, 'BC_REQUIRED', 'N° de bon de commande requis');
    }
    if (to === 'pv_sorti') {
      patch.pv_number = p.pv_number || o.pv_number;
      patch.pv_date = p.pv_date || ymd(o.pv_date) || ymd(new Date());
      if (!patch.pv_number) throw httpErr(400, 'PV_REQUIRED', 'N° de PV requis');
      await syncOrderDb(db, id); // fige les volumes réellement exécutés
    }
    if (to === 'paye' && !p.force) {
      const t = await recalcOrder(db, id);
      if (t.payment_status !== 'paye') throw httpErr(400, 'NOT_FULLY_PAID', 'Le montant total doit être encaissé avant le statut Payé');
    }
    await patchRow(db, 'prestation_orders', id, patch, ORDER_PATCH);
    await db.query(`UPDATE prestation_orders SET status = $2, status_changed_at = now() WHERE id = $1`, [id, to]);
    await logStatus(db, id, o.status, to, p.note, userId);
  });
  const updated = await getOrder(id);
  teamNotice(`Prestation ${updated.reference} : ${to}`, 'Changement de statut', [
    ['Référence', updated.reference], ['Client', updated.company_name], ['Intitulé', updated.title],
    ['Nouveau statut', to], ['Total TTC', `${new Intl.NumberFormat('fr-FR').format(Number(updated.total_ttc))} FCFA`],
  ]);
  return updated;
}

// ───────────────────────── Règlements ─────────────────────────
async function addPayment(orderId, p, userId) {
  if (!(num(p.amount) > 0)) throw httpErr(400, 'VALIDATION', 'Montant invalide');
  await tx(async (db) => {
    await db.query(
      `INSERT INTO prestation_payments (order_id, invoice_id, paid_at, method, reference, amount, notes, created_by)
       VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4,$5,$6,$7,$8)`,
      [orderId, p.invoice_id || null, p.paid_at || null, p.method || 'virement', p.reference || null, num(p.amount), p.notes || null, userId || null]);
    if (p.invoice_id) {
      await db.query(
        `UPDATE prestation_invoices i
            SET amount_paid = s.paid,
                status = CASE WHEN s.paid >= i.total_amount - 0.01 THEN 'paid' ELSE 'partial' END
           FROM (SELECT COALESCE(SUM(amount),0) AS paid FROM prestation_payments WHERE invoice_id = $1) s
          WHERE i.id = $1`, [p.invoice_id]);
    }
    const t = await recalcOrder(db, orderId);
    const { rows: [o] } = await db.query(`SELECT status FROM prestation_orders WHERE id = $1`, [orderId]);
    if (t.payment_status === 'paye' && o.status === 'pv_sorti') {
      await db.query(`UPDATE prestation_orders SET status = 'paye', status_changed_at = now() WHERE id = $1`, [orderId]);
      await logStatus(db, orderId, 'pv_sorti', 'paye', 'Encaissement total', userId);
    }
  });
  return getOrder(orderId);
}

// ───────────────────────── Factures ─────────────────────────
async function generateInvoices(orderId, opts = {}, userId) {
  await syncOrder(orderId);
  return tx(async (db) => {
    const order = await getOrder(orderId, db);
    let lines = order.lines.filter((l) => !l.invoiced && num(l.amount_ht) > 0);
    if (opts.line_ids && opts.line_ids.length) lines = lines.filter((l) => opts.line_ids.includes(l.id));
    if (!lines.length) throw httpErr(400, 'NOTHING_TO_INVOICE', 'Aucune prestation facturable (déjà facturée ou montant nul)');
    const mode = opts.mode || order.billing_mode;
    const groups = mode === 'per_line' ? lines.map((l) => [l]) : [lines];
    const out = [];
    for (const g of groups) {
      const ht = r2(g.reduce((s, l) => s + num(l.amount_ht), 0));
      const tva = r2((ht * num(order.vat_rate)) / 100);
      const { rows: [{ n }] } = await db.query(`SELECT next_prestation_seq('FAC') AS n`);
      const { rows: [inv] } = await db.query(
        `INSERT INTO prestation_invoices (invoice_number, order_id, client_id, kind, subtotal, vat_rate, vat_amount, total_amount, issue_date, due_date, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CURRENT_DATE,CURRENT_DATE + $9::int,$10)
         RETURNING id, invoice_number, kind, subtotal, vat_rate, vat_amount, total_amount,
                   issue_date::text AS issue_date, due_date::text AS due_date`,
        [n, orderId, order.client_id, mode === 'per_line' ? 'per_line' : 'combined', ht, order.vat_rate, tva, r2(ht + tva), opts.due_days ?? 30, userId || null]);
      for (const l of g) {
        const qty = l.billing_basis === 'planned' ? num(l.quantity_planned) : num(l.quantity_done);
        await db.query(
          `INSERT INTO prestation_invoice_lines (invoice_id, line_id, description, quantity, unit_price, amount_ht) VALUES ($1,$2,$3,$4,$5,$6)`,
          [inv.id, l.id, l.label, qty, l.unit_price_ht, l.amount_ht]);
      }
      const pdf = await generateInvoicePDF({ invoice: inv, order, lines: g });
      await db.query(`UPDATE prestation_invoices SET pdf_path = $2 WHERE id = $1`, [inv.id, pdf]);
      out.push({ ...inv, pdf_path: pdf });
    }
    return out;
  });
}

async function sendInvoiceEmail(invoiceId) {
  const { rows: [i] } = await query(
    `SELECT i.id, i.invoice_number, i.pdf_path, i.subtotal, i.vat_rate, i.vat_amount, i.total_amount,
            i.due_date::text AS due_date, o.reference, o.period_start::text AS ps, o.period_end::text AS pe,
            c.company_name, c.email
       FROM prestation_invoices i JOIN prestation_orders o ON o.id = i.order_id JOIN clients c ON c.id = i.client_id
      WHERE i.id = $1`, [invoiceId]);
  if (!i) throw httpErr(404, 'INVOICE_NOT_FOUND', 'Facture introuvable');
  const { rows: lines } = await query(
    `SELECT description, quantity, unit_price, amount_ht FROM prestation_invoice_lines WHERE invoice_id = $1`, [invoiceId]);
  const m = mail.buildInvoiceEmail({ invoice: i, lines });
  await notify.sendEmail({
    to: i.email, subject: m.subject, html: m.html, text: m.text,
    attachments: [{ filename: `${i.invoice_number}.pdf`, path: path.join(MEDIA, i.pdf_path) }],
  });
  await query(`UPDATE prestation_invoices SET status = CASE WHEN status = 'issued' THEN 'sent' ELSE status END, sent_at = now() WHERE id = $1`, [invoiceId]);
  return { sent: true };
}

// Notification interne (email équipe, même gabarit Outlook)
async function teamNotice(subject, title, rows, intro) {
  try { await emailService.sendTeamNotification(subject, mail.buildNoticeEmail({ title, intro, rows })); }
  catch (e) { logger.warn('[prestations] notification équipe:', e.message); }
}

// Envoi automatique programmé : génère les factures puis les envoie
async function processScheduledOrders() {
  const { rows } = await query(
    `SELECT o.id FROM prestation_orders o
      WHERE o.delivery_mode = 'auto' AND o.scheduled_at <= now() AND o.status <> 'paye'
        AND NOT EXISTS (SELECT 1 FROM prestation_invoices i WHERE i.order_id = o.id)`);
  for (const { id } of rows) {
    try {
      const invs = await generateInvoices(id, {}, null);
      for (const inv of invs) await sendInvoiceEmail(inv.id).catch((e) => logger.error('Envoi facture auto:', e.message));
      logger.info(`[prestations] commande ${id} facturée automatiquement (${invs.length} facture(s))`);
    } catch (e) { logger.error(`[prestations] échec facturation auto ${id}:`, e.message); }
  }
}

// Plans automatiques : préparation de la commande le N du mois pour le cycle écoulé
async function runPlan(plan) {
  const t = ymd(nowDouala()); const [y, m] = t.split('-').map(Number);
  const day = plan.day_of_month;
  const end = addDays(t, -1);
  const start = m === 1 ? `${y - 1}-12-${pad(day)}` : `${y}-${pad(m - 1)}-${pad(day)}`;
  const order = await createOrder({
    client_id: plan.client_id, account_ids: plan.account_ids, title: `${plan.title} (${start} au ${end})`,
    period_start: start, period_end: end, vat_rate: plan.vat_rate, billing_mode: plan.billing_mode, source: 'auto',
    delivery_mode: plan.auto_issue ? 'auto' : 'manual', scheduled_at: plan.auto_issue ? new Date() : null, lines: plan.lines,
  }, null);
  await query(`UPDATE prestation_auto_plans SET last_run_period = $2 WHERE id = $1`, [plan.id, t.slice(0, 7)]);
  teamNotice(`Commande préparée automatiquement : ${order.reference}`, 'Commande préparée automatiquement', [
    ['Référence', order.reference], ['Client', order.company_name], ['Période', `${start} au ${end}`],
    ['Total TTC', `${new Intl.NumberFormat('fr-FR').format(Number(order.total_ttc))} FCFA`],
    ['Envoi', plan.auto_issue ? 'Facturation et envoi automatiques' : 'Envoi manuel (à valider)'],
  ], 'La commande du cycle écoulé a été préparée. Vérifiez les volumes avant validation.');
  return order;
}

async function runAutoPlans() {
  const t = ymd(nowDouala());
  const { rows } = await query(
    `SELECT * FROM prestation_auto_plans WHERE active AND day_of_month = $1 AND (last_run_period IS NULL OR last_run_period <> $2)`,
    [Number(t.slice(8)), t.slice(0, 7)]);
  for (const p of rows) {
    try { await runPlan(p); logger.info(`[prestations] plan auto exécuté : ${p.title}`); }
    catch (e) { logger.error(`[prestations] plan auto ${p.id}:`, e.message); }
  }
}

// ───────────────────────── Point hebdomadaire client ─────────────────────────
async function buildReport(clientId, start, end) {
  const { rows: [client] } = await query(`SELECT id, company_name, email, phone FROM clients WHERE id = $1`, [clientId]);
  if (!client) throw httpErr(404, 'CLIENT_NOT_FOUND', 'Client introuvable');

  const scope = `($1::uuid = o.client_id OR $1::uuid = ANY(o.account_ids))`;
  const active = await query(`SELECT o.id FROM prestation_orders o WHERE ${scope} AND o.status IN ('commande','bc_sorti','en_cours')`, [clientId]);
  for (const { id } of active.rows) await syncOrder(id).catch((e) => logger.warn('sync rapport:', e.message));

  const { rows: orders } = await query(
    `SELECT ${ORDER_COLS} FROM prestation_orders o
      WHERE ${scope} AND (o.status <> 'paye' OR o.pv_date >= $2::date
            OR EXISTS (SELECT 1 FROM prestation_payments p WHERE p.order_id = o.id AND p.paid_at BETWEEN $2::date AND $3::date))
      ORDER BY o.created_at`, [clientId, start, end]);
  const ids = orders.map((o) => o.id);
  const { rows: lines } = ids.length
    ? await query(`SELECT ${LINE_COLS} FROM prestation_lines WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, sort_order`, [ids]) : { rows: [] };
  const { rows: [col] } = ids.length
    ? await query(`SELECT COALESCE(SUM(amount),0) AS s FROM prestation_payments WHERE order_id = ANY($1::uuid[]) AND paid_at BETWEEN $2::date AND $3::date`, [ids, start, end])
    : { rows: [{ s: 0 }] };

  const byId = Object.fromEntries(orders.map((o) => [o.id, o]));
  const summary = {
    in_progress: orders.filter((o) => ['bc_sorti', 'en_cours'].includes(o.status)).length,
    delivered: orders.filter((o) => ['pv_sorti', 'paye'].includes(o.status) && o.pv_date && o.pv_date >= start && o.pv_date <= end).length,
    collected: r2(col.s),
  };
  const activities = lines.map((l) => {
    const o = byId[l.order_id];
    return { reference: o.reference, label: l.label, service_type: l.service_type, unit: l.unit_label,
      done: num(l.quantity_done), planned: num(l.quantity_planned), failed: num(l.quantity_failed),
      status: o.status, metrics: l.metrics || {}, pv: o.pv_number ? `PV n° ${o.pv_number}` : 'PV en attente' };
  });
  const finance = orders.map((o) => ({ reference: o.reference, bc_number: o.bc_number || '-', total_ttc: num(o.total_ttc),
    paid: num(o.amount_paid), balance: r2(num(o.total_ttc) - num(o.amount_paid)), payment_status: o.payment_status, status: o.status }));

  const data = { client, start, end, summary, activities, finance };
  const pdfPath = await generateReportPDF(data);
  const token = crypto.randomBytes(24).toString('hex');
  const { rows: [rep] } = await query(
    `INSERT INTO prestation_reports (client_id, period_start, period_end, summary, pdf_path, public_token)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (client_id, period_start, period_end)
     DO UPDATE SET summary = EXCLUDED.summary, pdf_path = EXCLUDED.pdf_path
     RETURNING id, client_id, period_start::text AS period_start, period_end::text AS period_end, summary, pdf_path, public_token, channels_sent, sent_at`,
    [clientId, start, end, JSON.stringify({ ...summary, activities, finance }), pdfPath, token]);
  return rep;
}

async function loadReport(reportId) {
  const { rows: [r] } = await query(
    `SELECT r.id, r.client_id, r.summary, r.pdf_path, r.public_token, r.period_start::text AS ps, r.period_end::text AS pe,
            c.company_name, c.email
       FROM prestation_reports r JOIN clients c ON c.id = r.client_id WHERE r.id = $1`, [reportId]);
  if (!r) throw httpErr(404, 'REPORT_NOT_FOUND', 'Rapport introuvable');
  return r;
}

function renderReportEmail(r) {
  const link = `${process.env.API_BASE_URL || 'https://api.numericexport.com'}/api/v1/prestations/reports/public/${r.public_token}`;
  return { link, ...mail.buildReportEmail({ client: { company_name: r.company_name }, start: r.ps, end: r.pe, summary: r.summary || {}, link }) };
}

async function previewReportEmail(reportId) {
  return renderReportEmail(await loadReport(reportId)).html;
}

async function sendReport(reportId, opts = {}) {
  const r = await loadReport(reportId);
  const m = renderReportEmail(r);
  const to = (opts.emails && opts.emails.length ? opts.emails : [r.email]).filter(Boolean);
  if (!to.length) throw httpErr(400, 'NO_RECIPIENT', 'Aucune adresse email destinataire');
  await notify.sendEmail({
    to: to.join(','), subject: m.subject, html: m.html, text: m.text,
    attachments: [{ filename: `Point_avancement_${r.ps}_${r.pe}.pdf`, path: path.join(MEDIA, r.pdf_path) }],
  });
  await query(`UPDATE prestation_reports SET channels_sent = '{email}', sent_at = now() WHERE id = $1`, [reportId]);
  return { sent: ['email'], errors: [], link: m.link, to };
}

async function runDueSchedules() {
  const n = nowDouala();
  const { rows } = await query(
    `SELECT * FROM prestation_report_schedules WHERE active AND weekday = $1 AND hour = $2
        AND (last_run_at IS NULL OR last_run_at < now() - interval '6 days')`, [n.getDay(), n.getHours()]);
  const end = ymd(n); const start = addDays(end, -6);
  for (const s of rows) {
    try {
      const rep = await buildReport(s.client_id, start, end);
      await sendReport(rep.id, { channels: s.channels, emails: s.emails, whatsapp: s.whatsapp_numbers });
      await query(`UPDATE prestation_report_schedules SET last_run_at = now() WHERE id = $1`, [s.id]);
    } catch (e) { logger.error(`[prestations] rapport planifié ${s.id}:`, e.message); }
  }
}

// ───────────────────────── Export CSV (UTF-8, séparateur ;) ─────────────────────────
async function exportCSV(f = {}) {
  const { where, params } = buildWhere(f);
  const { rows } = await query(`${LIST_SQL} ${where} ORDER BY o.created_at DESC`, params);
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const money = (n) => String(r2(n)).replace('.', ',');
  const head = ['Référence', 'Client', 'Intitulé', 'Services', 'Début', 'Fin', 'Statut opérationnel', 'Statut paiement',
    'N° BC', 'Date BC', 'N° PV', 'Date PV', 'Total HT', 'TVA', 'Total TTC', 'Encaissé', 'Reste à payer'];
  const lines = rows.map((o) => [o.reference, o.company_name, o.title, (o.services || []).join(' + '), o.period_start, o.period_end,
    o.status, o.payment_status, o.bc_number, o.bc_date, o.pv_number, o.pv_date, money(o.total_ht), money(o.total_tva),
    money(o.total_ttc), money(o.amount_paid), money(num(o.total_ttc) - num(o.amount_paid))].map(esc).join(';'));
  return '\uFEFF' + [head.join(';'), ...lines].join('\r\n');
}

// ───────────────────────── Analytics ─────────────────────────
async function analytics({ start, end } = {}) {
  const y = new Date().getFullYear();
  start = start || `${y}-01-01`; end = end || `${y}-12-31`;
  const range = `o.period_end >= $1::date AND o.period_start <= $2::date`;
  const { rows: [k] } = await query(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(total_ttc),0) AS ordered,
            COALESCE(SUM(total_ttc) FILTER (WHERE bc_number IS NOT NULL),0) AS engaged,
            COALESCE(SUM(total_ttc) FILTER (WHERE status IN ('pv_sorti','paye')),0) AS realized,
            COALESCE(SUM(amount_paid),0) AS collected,
            COALESCE(SUM(total_ttc - amount_paid) FILTER (WHERE status IN ('pv_sorti','paye') AND total_ttc > amount_paid),0) AS outstanding
       FROM prestation_orders o WHERE ${range}`, [start, end]);
  const { rows: services } = await query(
    `SELECT l.service_type, COUNT(DISTINCT o.id) AS orders, COALESCE(SUM(l.quantity_done),0) AS volume,
            COALESCE(SUM(l.amount_ht),0) AS amount_ht, COALESCE(SUM(l.amount_ht * (1 + o.vat_rate/100)),0) AS amount_ttc
       FROM prestation_lines l JOIN prestation_orders o ON o.id = l.order_id
      WHERE ${range} GROUP BY 1 ORDER BY 5 DESC`, [start, end]);
  const { rows: [d] } = await query(
    `SELECT ROUND(AVG(p.last_paid - o.pv_date)::numeric, 1) AS avg_days, COUNT(*) AS n
       FROM prestation_orders o
       JOIN (SELECT order_id, MAX(paid_at) AS last_paid FROM prestation_payments GROUP BY 1) p ON p.order_id = o.id
      WHERE o.payment_status = 'paye' AND o.pv_date IS NOT NULL AND ${range}`, [start, end]);
  const eng = await query(`SELECT to_char(o.period_end,'YYYY-MM') AS month, SUM(o.total_ttc) AS v FROM prestation_orders o WHERE ${range} GROUP BY 1`, [start, end]);
  const col = await query(`SELECT to_char(paid_at,'YYYY-MM') AS month, SUM(amount) AS v FROM prestation_payments WHERE paid_at BETWEEN $1::date AND $2::date GROUP BY 1`, [start, end]);
  const months = {};
  eng.rows.forEach((r) => { months[r.month] = { month: r.month, engaged: num(r.v), collected: 0 }; });
  col.rows.forEach((r) => { months[r.month] = { month: r.month, engaged: 0, ...months[r.month], collected: num(r.v) }; });
  return {
    start, end,
    kpis: { orders: num(k.orders), ordered: num(k.ordered), engaged: num(k.engaged), realized: num(k.realized),
      collected: num(k.collected), outstanding: num(k.outstanding) },
    services: services.map((s) => ({ ...s, orders: num(s.orders), volume: num(s.volume), amount_ht: num(s.amount_ht), amount_ttc: num(s.amount_ttc) })),
    recovery: { avg_days: d.avg_days === null ? null : num(d.avg_days), paid_orders: num(d.n) },
    monthly: Object.values(months).sort((a, b) => a.month.localeCompare(b.month)),
  };
}

module.exports = {
  STATUSES, SERVICE_TYPES, createOrder, getOrder, listOrders, updateOrder, addLine, updateLine, removeLine,
  syncOrder, changeStatus, addPayment, generateInvoices, sendInvoiceEmail, processScheduledOrders,
  runPlan, runAutoPlans, buildReport, sendReport, previewReportEmail, runDueSchedules, exportCSV, analytics,
};
