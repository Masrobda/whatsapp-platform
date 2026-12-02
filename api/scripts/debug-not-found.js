const fs = require('fs');
const path = require('path');
const { query } = require('../src/config/database');

function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = firstLine.includes('\t') ? '\t' : (firstLine.includes(';') ? ';' : ',');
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
  if (s.includes('READ'))      return 'read';
  if (s.includes('DELIVER'))   return 'delivered';
  if (s.includes('FAIL'))      return 'failed';
  if (s.includes('SENT'))      return 'sent';
  return null;
}

function parseScheduleAt(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m;
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi));
}

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('Usage: node scripts/debug-not-found.js <csv>'); process.exit(1); }

  const rows = parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
  const header = rows.shift().map(h => h.trim());
  const idxPhone = header.indexOf('PhoneNumber');
  const idxStatus = header.indexOf('Status');
  const idxSched = header.indexOf('ScheduleAt');

  const notFound = [];
  const found = [];
  let tooOld = 0;
  let phoneOnlyInCSV = 0;

  for (const r of rows) {
    const phone = String(r[idxPhone] || '').trim().replace(/\D/g, '');
    const st = mapStatus(r[idxStatus]);
    const sched = parseScheduleAt(r[idxSched]);
    if (!phone || !st || !sched) continue;

    // Chercher dans TOUTE l'historique, sans filtre de date
    const res = await query(
      `SELECT id, wa_status, created_at, recipient_phone
         FROM messages
        WHERE recipient_phone = ANY(ARRAY[$1, '+' || $1, '00' || $1])
          AND template_name LIKE 'next_soc%'
          AND created_at BETWEEN $2::timestamptz - INTERVAL '24 hours'
                             AND $2::timestamptz + INTERVAL '24 hours'
        ORDER BY ABS(EXTRACT(EPOCH FROM (created_at - $2::timestamptz)))
        LIMIT 3`,
      [phone, sched.toISOString()]
    );

    if (res.rows.length === 0) {
      // Vérifier si le phone existe au moins dans messages
      const phoneExists = await query(
        `SELECT 1 FROM messages
          WHERE recipient_phone = ANY(ARRAY[$1, '+' || $1, '00' || $1])
            AND template_name LIKE 'next_soc%'
          LIMIT 1`,
        [phone]
      );
      if (phoneExists.rows.length === 0) {
        phoneOnlyInCSV++;
      } else {
        tooOld++; // phone existe mais pas à cette date
      }
      notFound.push({ phone, status: st, schedule: sched.toISOString() });
    } else {
      found.push({
        phone, status: st, schedule: sched.toISOString(),
        closest: res.rows[0].created_at,
        closest_phone: res.rows[0].recipient_phone,
        delta_min: Math.round((new Date(res.rows[0].created_at) - sched) / 60000),
      });
    }
  }

  console.log(`\n📊 Analyse`);
  console.log(`   Total CSV       : ${rows.length}`);
  console.log(`   Trouvés (±24h)  : ${found.length}`);
  console.log(`   Non trouvés     : ${notFound.length}`);
  console.log(`     dont phone absent en DB  : ${phoneOnlyInCSV}`);
  console.log(`     dont phone existe mais hors fenêtre 24h : ${tooOld}`);

  console.log(`\n--- 10 premiers "non trouvés" avec phone existant ---`);
  const sample = found.slice(0, 0); // reset
  const problematic = [];
  for (const nf of notFound.slice(0, 50)) {
    const ex = await query(
      `SELECT recipient_phone, created_at, wa_status
         FROM messages
        WHERE recipient_phone = ANY(ARRAY[$1, '+' || $1, '00' || $1])
          AND template_name LIKE 'next_soc%'
        ORDER BY created_at DESC
        LIMIT 1`,
      [nf.phone]
    );
    if (ex.rows.length > 0) {
      problematic.push({
        csv_phone: nf.phone,
        csv_schedule: nf.schedule,
        db_phone: ex.rows[0].recipient_phone,
        db_created: ex.rows[0].created_at,
        db_status: ex.rows[0].wa_status,
      });
    }
  }
  console.table(problematic.slice(0, 15));

  console.log(`\n--- 10 "trouvés" (delta temporel) ---`);
  console.table(found.slice(0, 10).map(f => ({
    phone: f.phone,
    csv_schedule: f.schedule,
    closest: f.closest,
    delta_min: f.delta_min,
    phone_match: f.phone === f.closest_phone ? 'oui' : `NON (${f.closest_phone})`,
  })));

  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
