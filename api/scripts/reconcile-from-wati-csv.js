#!/usr/bin/env node
// scripts/reconcile-from-wati-csv.js
// Rattrape les statuts depuis un export CSV Wati
//
// Usage :
//   node scripts/reconcile-from-wati-csv.js wati_status.csv
//   node scripts/reconcile-from-wati-csv.js wati_status.csv --dry
//   node scripts/reconcile-from-wati-csv.js wati_status.csv --apply
//   node scripts/reconcile-from-wati-csv.js wati_status.csv --apply --key-type=wamid

const fs = require('fs');
const path = require('path');
const { query } = require('../src/config/database');

// ── Arguments & constantes ──
const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const APPLY = args.includes('--apply');
const keyArg = args.find(a => a.startsWith('--key-type='));
const KEY_TYPE = keyArg
  ? keyArg.split('=')[1].trim().toLowerCase()
  : (process.env.WATI_CSV_KEY_TYPE || 'wati_local_id').toLowerCase();

const CHUNK_SIZE = 500;
const TS_FIELD = {
  sent: 'sent_at',
  delivered: 'delivered_at',
  read: 'read_at',
  failed: 'failed_at',
};

const RANK = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 1 };
const MAX_CURRENT_RANK = { sent: 0, delivered: 1, read: 2, failed: 2 };
const RANK_SQL = `(CASE COALESCE(wa_status::text, 'queued')
  WHEN 'queued' THEN 0
  WHEN 'sent' THEN 1
  WHEN 'delivered' THEN 2
  WHEN 'read' THEN 3
  ELSE 4
END)`;

if (!file || !fs.existsSync(file)) {
  console.error('Usage: node scripts/reconcile-from-wati-csv.js <fichier.csv> [--dry|--apply] [--key-type=wamid|wati_local_id]');
  process.exit(1);
}

// ── Parseur CSV (tab, ; ou ,) ──
function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  let delim = '\t';
  if (semiCount > tabCount && semiCount > commaCount) delim = ';';
  else if (commaCount > tabCount) delim = ',';

  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQ = false;
      else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell.length || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

function mapStatus(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s.includes('READ'))    return 'read';
  if (s.includes('DELIVER')) return 'delivered';
  if (s.includes('FAIL'))    return 'failed';
  if (s.includes('SENT'))    return 'sent';
  return null;
}

// "02/12/2026 11:20" → Date UTC
function parseScheduleAt(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m;
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi));
}

function findColumnIndex(header, candidates) {
  const lowerHeader = header.map(h => h.toLowerCase());
  for (const name of candidates) {
    const exact = header.indexOf(name);
    if (exact >= 0) return exact;
    const ci = lowerHeader.indexOf(name.toLowerCase());
    if (ci >= 0) return ci;
  }
  return -1;
}

function chunkArray(arr, size = CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

// ── Mise à jour par lot via message_id_index ──
async function applyChunk(status, keys, stats) {
  const keyColumn = KEY_TYPE === 'wamid' ? 'wa_message_id' : 'wati_local_id';
  const ts = TS_FIELD[status];

  const idx = await query(
    `UPDATE message_id_index
        SET wa_status = $1
      WHERE ${keyColumn} = ANY($2::text[])
        AND ${RANK_SQL} <= $3
    RETURNING message_id, client_id`,
    [status, keys, MAX_CURRENT_RANK[status]]
  );
  stats.updated += idx.rowCount;
  if (idx.rowCount === 0) return;

  const ids = idx.rows.map(r => r.message_id);

  // messages
  const m = await query(
    `UPDATE messages
        SET wa_status = $1,
            ${ts} = COALESCE(${ts}, NOW())
            ${status === 'failed' ? `, wa_error_message = COALESCE(NULLIF(wa_error_message, ''), 'Échec WATI (CSV)')` : ''}
      WHERE id = ANY($2::uuid[])
        AND created_at > NOW() - INTERVAL '10 days'`,
    [status, ids]
  );
  stats.messages_updated = (stats.messages_updated || 0) + m.rowCount;

  // messages_client_*
  const byClient = new Map();
  for (const r of idx.rows) {
    if (!byClient.has(r.client_id)) byClient.set(r.client_id, []);
    byClient.get(r.client_id).push(r.message_id);
  }
  for (const [clientId, clientIds] of byClient) {
    const table = `messages_client_${String(clientId).replace(/-/g, '_')}`;
    try {
      const r = await query(
        `UPDATE ${table}
            SET wa_status = $1,
                ${ts} = COALESCE(${ts}, NOW())
                ${status === 'failed' ? `, wa_error_message = COALESCE(NULLIF(wa_error_message, ''), 'Échec WATI (CSV)')` : ''}
          WHERE id = ANY($2::uuid[])
            AND created_at > NOW() - INTERVAL '10 days'`,
        [status, clientIds]
      );
      stats.client_updated = (stats.client_updated || 0) + r.rowCount;
    } catch (err) {
      stats.client_errors = stats.client_errors || [];
      stats.client_errors.push(`${table}: ${err.message}`);
    }
  }

  // mysql_invoices_all
  try {
    let r;
    if (status === 'failed') {
      r = await query(
        `UPDATE mysql_invoices_all
            SET whatsapp_status = 'failed',
                whatsapp_error  = COALESCE(whatsapp_error, 'Échec WATI (CSV)')
          WHERE whatsapp_message_id = ANY($1::uuid[])`,
        [ids]
      );
    } else {
      r = await query(
        `UPDATE mysql_invoices_all
            SET whatsapp_status = $1,
                whatsapp_error  = NULL
          WHERE whatsapp_message_id = ANY($2::uuid[])`,
        [status, ids]
      );
    }
    stats.invoice_updated = (stats.invoice_updated || 0) + r.rowCount;
  } catch (err) {
    stats.invoice_errors = stats.invoice_errors || [];
    stats.invoice_errors.push(err.message);
  }
}

(async () => {
  // ── 1. Lecture CSV ──
  const rows = parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
  const header = rows.shift().map(h => h.trim());
  console.log(`📄 ${rows.length} lignes — colonnes : ${header.join(' | ')}`);

  const idx = {
    phone:    findColumnIndex(header, ['PhoneNumber', 'Phone', 'RecipientPhone']),
    status:   findColumnIndex(header, ['Status']),
    reason:   findColumnIndex(header, ['Failure reason', 'FailureReason', 'Error']),
    schedule: findColumnIndex(header, ['ScheduleAt', 'CreatedAt', 'SentAt']),
    key:      KEY_TYPE === 'wamid'
      ? findColumnIndex(header, ['WaId', 'WhatsAppMessageId', 'MessageId', 'Id'])
      : findColumnIndex(header, ['LocalId', 'WatiLocalId', 'MessageId', 'Id']),
  };

  const hasKeyColumn = idx.key >= 0;
  if (idx.status < 0 || (!hasKeyColumn && (idx.phone < 0 || idx.schedule < 0))) {
    console.error('❌ Colonnes manquantes : Status requis + (colonne ID pour message_id_index OU PhoneNumber + ScheduleAt).');
    process.exit(1);
  }

  // ── 2. Groupement par statut ──
  const byStatus = { sent: [], delivered: [], read: [], failed: [] };
  let ignored = 0;

  for (const r of rows) {
    const st     = mapStatus(r[idx.status]);
    const key    = hasKeyColumn ? String(r[idx.key] || '').trim() : '';
    const phone  = idx.phone >= 0 ? String(r[idx.phone] || '').trim().replace(/\D/g, '') : '';
    const schedule = idx.schedule >= 0 ? parseScheduleAt(r[idx.schedule]) : null;
    const reason = idx.reason >= 0 ? String(r[idx.reason] || '').trim() || null : null;

    if (!st || (!key && (!phone || !schedule))) {
      ignored++;
      continue;
    }
    byStatus[st].push({ key, phone, schedule, reason });
  }

  console.log(`\n📊 Statuts CSV (mode clé : ${hasKeyColumn ? KEY_TYPE : 'phone+schedule'}) :`);
  for (const st of ['read', 'delivered', 'sent', 'failed']) {
    console.log(`   ${st.padEnd(10)} : ${byStatus[st].length}`);
  }
  console.log(`   ignorées   : ${ignored}`);

  const totalValid = byStatus.read.length + byStatus.delivered.length + byStatus.sent.length + byStatus.failed.length;
  if (totalValid === 0) {
    console.log('\n⚠️ Aucun statut valide à traiter.');
    process.exit(0);
  }

  // ── 3. Matching + update ──
  const order = ['sent', 'failed', 'delivered', 'read'];
  const stats = {
    matched: 0,
    updated: 0,
    messages_updated: 0,
    client_updated: 0,
    invoice_updated: 0,
    skipped_no_match: 0,
    client_errors: [],
    invoice_errors: [],
  };

  for (const status of order) {
    const list = byStatus[status];
    if (list.length === 0) continue;

    // Chemin A : clé présente dans le CSV → utilise applyChunk sur message_id_index
    if (hasKeyColumn) {
      const uniqueKeys = [...new Set(list.map(x => x.key).filter(Boolean))];
      const keyColumn = KEY_TYPE === 'wamid' ? 'wa_message_id' : 'wati_local_id';

      const found = await query(
        `SELECT ${keyColumn} AS key_val
           FROM message_id_index
          WHERE ${keyColumn} = ANY($1::text[])
            AND ${RANK_SQL} <= $2`,
        [uniqueKeys, MAX_CURRENT_RANK[status]]
      );

      const matchedKeys = [...new Set(found.rows.map(r => r.key_val))];
      stats.matched += matchedKeys.length;
      stats.skipped_no_match += Math.max(0, uniqueKeys.length - matchedKeys.length);

      if (matchedKeys.length === 0) {
        console.log(`   ${status.padEnd(10)} : 0/${uniqueKeys.length} match`);
        continue;
      }

      if (!APPLY) {
        console.log(`   ${status.padEnd(10)} : ${matchedKeys.length} clés prêtes à passer en '${status}' (dry-run)`);
        continue;
      }

      for (const chunk of chunkArray(matchedKeys, CHUNK_SIZE)) {
        await applyChunk(status, chunk, stats);
      }
      console.log(`   ${status.padEnd(10)} : ${matchedKeys.length} clés traitées`);
      continue;
    }

    // Chemin B : repli sur (PhoneNumber, ScheduleAt) si le CSV n'a pas de colonne d'ID
    const phones    = list.map(x => x.phone);
    const schedules = list.map(x => x.schedule.toISOString());
    const reasons   = list.map(x => x.reason);

    const matches = await query(
      `SELECT
         m.id,
         m.client_id,
         m.wa_status,
         m.recipient_phone,
         m.created_at,
         c.phone,
         c.schedule_at,
         c.reason
       FROM messages m
       JOIN UNNEST($1::text[], $2::timestamptz[], $3::text[]) AS c(phone, schedule_at, reason)
         ON m.recipient_phone = ANY(ARRAY[c.phone, '+' || c.phone])
         AND m.created_at BETWEEN c.schedule_at - INTERVAL '2 DAYS'
                              AND c.schedule_at + INTERVAL '10 minutes'
         AND m.template_name LIKE 'next_soc03%'
       WHERE m.created_at > NOW() - INTERVAL '30 days'
         AND (CASE COALESCE(m.wa_status::text,'queued')
                WHEN 'queued' THEN 0 WHEN 'sent' THEN 1
                WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 4 END)
             <= $4`,
      [phones, schedules, reasons, RANK[status]]
    );

    const chosen = new Map();
    for (const row of matches.rows) {
      const key = `${row.phone}|${row.schedule_at}`;
      const dist = Math.abs(new Date(row.created_at).getTime() - new Date(row.schedule_at).getTime());
      const existing = chosen.get(key);
      if (!existing || dist < existing.dist) {
        chosen.set(key, { ...row, dist });
      }
    }

    const ids = [...chosen.values()].map(r => r.id);
    stats.matched += ids.length;
    stats.skipped_no_match += list.length - ids.length;

    if (ids.length === 0) {
      console.log(`   ${status.padEnd(10)} : 0 match`);
      continue;
    }

    if (!APPLY) {
      console.log(`   ${status.padEnd(10)} : ${ids.length} messages prêts à passer en '${status}' (dry-run)`);
      continue;
    }

    const tsField = TS_FIELD[status];
    for (const idChunk of chunkArray(ids, CHUNK_SIZE)) {
      const upd = await query(
        `UPDATE messages m
            SET wa_status = $1,
                ${tsField} = COALESCE(m.${tsField}, r.schedule_at)
                ${status === 'failed' ? `, wa_error_message = COALESCE(NULLIF(m.wa_error_message,''), r.reason, 'Échec WATI (CSV)')` : ''}
           FROM (
             SELECT DISTINCT ON (m2.id)
               m2.id, c.schedule_at, c.reason
             FROM messages m2
             JOIN UNNEST($2::text[], $3::timestamptz[], $4::text[]) AS c(phone, schedule_at, reason)
               ON m2.recipient_phone = ANY(ARRAY[c.phone, '+' || c.phone])
               AND m2.created_at BETWEEN c.schedule_at - INTERVAL '2 DAYS'
                                    AND c.schedule_at + INTERVAL '10 minutes'
               AND m2.template_name LIKE 'next_soc03%'
             WHERE m2.id = ANY($5::uuid[])
           ) r
           WHERE m.id = r.id`,
        [status, phones, schedules, reasons, idChunk]
      );
      stats.updated += upd.rowCount;
      stats.messages_updated = (stats.messages_updated || 0) + upd.rowCount;

      const byClient = new Map();
      for (const row of chosen.values()) {
        if (!idChunk.includes(row.id)) continue;
        if (!byClient.has(row.client_id)) byClient.set(row.client_id, []);
        byClient.get(row.client_id).push(row.id);
      }
      for (const [clientId, clientIds] of byClient) {
        const tbl = `messages_client_${String(clientId).replace(/-/g, '_')}`;
        try {
          const r = await query(
            `UPDATE ${tbl}
                SET wa_status = $1,
                    ${tsField} = COALESCE(${tsField}, NOW())
                    ${status === 'failed' ? `, wa_error_message = COALESCE(NULLIF(wa_error_message,''), 'Échec WATI (CSV)')` : ''}
              WHERE id = ANY($2::uuid[])`,
            [status, clientIds]
          );
          stats.client_updated = (stats.client_updated || 0) + r.rowCount;
        } catch (err) {
          stats.client_errors.push(`${tbl}: ${err.message}`);
        }
      }

      try {
        const r = status === 'failed'
          ? await query(
              `UPDATE mysql_invoices_all
                  SET whatsapp_status = 'failed',
                      whatsapp_error  = COALESCE(whatsapp_error, 'Échec WATI (CSV)')
                WHERE whatsapp_message_id = ANY($1::uuid[])`,
              [idChunk]
            )
          : await query(
              `UPDATE mysql_invoices_all
                  SET whatsapp_status = $1,
                      whatsapp_error  = NULL
                WHERE whatsapp_message_id = ANY($2::uuid[])`,
              [status, idChunk]
            );
        stats.invoice_updated = (stats.invoice_updated || 0) + r.rowCount;
      } catch (err) {
        stats.invoice_errors.push(err.message);
      }
    }

    console.log(`   ${status.padEnd(10)} : ${ids.length} messages traités`);
  }

  // ── 4. Résumé ──
  console.log(`\n📊 Résultat :`);
  console.log(`   matchés              : ${stats.matched}`);
  console.log(`   index / lignes mis à jour : ${stats.updated}`);
  console.log(`   messages mis à jour  : ${stats.messages_updated}`);
  console.log(`   messages_client_*    : ${stats.client_updated}`);
  console.log(`   mysql_invoices_all   : ${stats.invoice_updated}`);
  console.log(`   non trouvés en DB    : ${stats.skipped_no_match}`);

  if (stats.client_errors.length) {
    console.warn(`   ⚠️ erreurs messages_client_* : ${stats.client_errors.length}`);
  }
  if (stats.invoice_errors.length) {
    console.warn(`   ⚠️ erreurs mysql_invoices_all : ${stats.invoice_errors.length}`);
  }
  if (!APPLY) console.log(`\n--dry : aucune écriture. Relancer avec --apply pour appliquer.`);

  process.exit(0);
})().catch(err => {
  console.error('❌', err);
  process.exit(1);
});
