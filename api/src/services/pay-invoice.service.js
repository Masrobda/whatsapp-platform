// api/src/services/pay-invoice.service.js
'use strict';

const { query } = require('../config/database');
const { redis } = require('../config/redis');
const logger = require('../utils/logger');

const CACHE_TTL = parseInt(process.env.PAY_INVOICE_CACHE_TTL || '86400', 10); // 24h
const TRACK_LIST = 'pay:clicks:queue';

function cacheKey(numeroFacture) {
  return `pay:inv:${String(numeroFacture).trim()}`;
}

/**
 * Facture depuis Redis, sinon PG → Redis
 */
async function getInvoiceByNumero(numeroFacture) {
  const key = cacheKey(numeroFacture);
  try {
    const cached = await redis.get(key);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (e) {
    logger.warn('[PAY] redis get:', e.message);
  }

  const result = await query(
    `SELECT
       ib.numero_facture,
       ib.numero_contrat,
       ib.montant,
       ib.lien_pdf,
       c.client_name
     FROM mysql_invoices_all ib
     LEFT JOIN contracts c ON c.contract_number = ib.numero_contrat
     WHERE ib.numero_facture = $1
     ORDER BY ib.date_creation DESC
     LIMIT 1`,
    [String(numeroFacture).trim()]
  );

  if (!result.rows.length) return null;

  const row = {
    numero_facture: result.rows[0].numero_facture,
    numero_contrat: result.rows[0].numero_contrat,
    montant: result.rows[0].montant,
    lien_pdf: result.rows[0].lien_pdf,
    client_name: result.rows[0].client_name || null,
  };

  try {
    await redis.set(key, JSON.stringify(row), 'EX', CACHE_TTL);
  } catch (e) {
    logger.warn('[PAY] redis set:', e.message);
  }

  return row;
}

/**
 * Tracking ultra-léger : push Redis (pas d'attente PG sur le chemin critique)
 */
async function trackClick({
  numero_facture,
  numero_contrat,
  method, // 'open' | 'orange' | 'mtn'
  ip,
  userAgent,
}) {
  const payload = JSON.stringify({
    numero_facture: numero_facture || null,
    numero_contrat: numero_contrat || null,
    method: method || 'open',
    ip: ip || null,
    user_agent: (userAgent || '').slice(0, 400),
    at: new Date().toISOString(),
  });

  try {
    await redis.lpush(TRACK_LIST, payload);
    // garde la file bornée (évite croissance mémoire Redis)
    await redis.ltrim(TRACK_LIST, 0, 50000);
  } catch (e) {
    logger.warn('[PAY] track redis:', e.message);
  }

  // flush async optionnel vers PG (ne bloque jamais la réponse)
  setImmediate(() => {
    flushTrackBatch(20).catch(() => {});
  });
}

async function flushTrackBatch(limit = 50) {
  const rows = [];
  for (let i = 0; i < limit; i++) {
    const raw = await redis.rpop(TRACK_LIST);
    if (!raw) break;
    try {
      rows.push(JSON.parse(raw));
    } catch (_) {}
  }
  if (!rows.length) return 0;

  // insert multi (simple boucle — volume faible par tick)
  for (const r of rows) {
    try {
      await query(
        `INSERT INTO invoice_payment_clicks
           (numero_facture, numero_contrat, method, ip, user_agent, clicked_at)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()))`,
        [
          r.numero_facture,
          r.numero_contrat,
          r.method,
          r.ip,
          r.user_agent,
          r.at,
        ]
      );
      // compat ancienne table
      await query(
        `INSERT INTO bot_link_clicks (ip, user_agent, type, metadata, clicked_at)
         VALUES ($1, $2, 'pay', $3, COALESCE($4::timestamptz, NOW()))`,
        [
          r.ip,
          r.user_agent,
          JSON.stringify({
            numeroFacture: r.numero_facture,
            contrat: r.numero_contrat,
            method: r.method,
          }),
          r.at,
        ]
      );
    } catch (e) {
      logger.warn('[PAY] flush pg:', e.message);
    }
  }
  return rows.length;
}

function buildUssd(method, numeroFacture, contrat) {
  if (method === 'orange') {
    const raw = `#150*3*1*2*${numeroFacture}*1#`;
    return { raw, tel: `tel:${raw.replace(/#/g, '%23')}` };
  }
  if (method === 'mtn') {
    const raw = `*126*2*1*1*${contrat}#`;
    return { raw, tel: `tel:${raw.replace(/#/g, '%23')}` };
  }
  return null;
}

module.exports = {
  getInvoiceByNumero,
  trackClick,
  flushTrackBatch,
  buildUssd,
  CACHE_TTL,
};
