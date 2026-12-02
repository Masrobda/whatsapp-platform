#!/usr/bin/env node
// scripts/verify-csv-coverage.js
// Vérifie combien de numéros du CSV Wati existent dans mysql_invoices_all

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

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('Usage: node verify-csv-coverage.js <csv>'); process.exit(1); }

  const rows = parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
  const header = rows.shift().map(h => h.trim());
  const idxPhone = header.indexOf('PhoneNumber');
  if (idxPhone < 0) { console.error('Colonne PhoneNumber absente'); process.exit(1); }

  // Extraire les numéros uniques (nettoyés, sans +)
  const phones = new Set();
  for (const r of rows) {
    const phone = String(r[idxPhone] || '').trim().replace(/\D/g, '');
    if (phone.length >= 8) phones.add(phone);
  }
  console.log(`📄 ${phones.size} numéros uniques dans le CSV`);

  // Charger les numéros dans une temp table
  const phoneArr = [...phones];

  // 1. Numéros dans mysql_invoices_all (par telephone)
  const invMatch = await query(
    `SELECT
       COUNT(DISTINCT REGEXP_REPLACE(telephone, '[^0-9]', '', 'g')) AS nb_phones,
       COUNT(*) AS nb_factures
     FROM mysql_invoices_all
     WHERE REGEXP_REPLACE(telephone, '[^0-9]', '', 'g') = ANY($1)`,
    [phoneArr]
  );
  console.log(`\n📊 Dans mysql_invoices_all (par telephone) :`);
  console.log(`   Numéros trouvés  : ${invMatch.rows[0].nb_phones} / ${phones.size}`);
  console.log(`   Factures liées    : ${invMatch.rows[0].nb_factures}`);

  // 2. Numéros dans messages (via recipient_phone)
  const msgMatch = await query(
    `SELECT COUNT(DISTINCT REGEXP_REPLACE(recipient_phone, '[^0-9]', '', 'g')) AS nb_phones
     FROM messages
     WHERE REGEXP_REPLACE(recipient_phone, '[^0-9]', '', 'g') = ANY($1)
       AND created_at > NOW() - INTERVAL '30 days'
       AND template_name LIKE 'next_soc%'`,
    [phoneArr]
  );
  console.log(`\n📊 Dans messages (30 derniers jours) :`);
  console.log(`   Numéros trouvés  : ${msgMatch.rows[0].nb_phones} / ${phones.size}`);

  // 3. Numéros dans whatsapp_valid_contacts
  const wvcMatch = await query(
    `SELECT COUNT(DISTINCT REGEXP_REPLACE(whatsapp_phone, '[^0-9]', '', 'g')) AS nb_phones
     FROM whatsapp_valid_contacts
     WHERE REGEXP_REPLACE(whatsapp_phone, '[^0-9]', '', 'g') = ANY($1)`,
    [phoneArr]
  );
  console.log(`\n📊 Dans whatsapp_valid_contacts :`);
  console.log(`   Numéros trouvés  : ${wvcMatch.rows[0].nb_phones} / ${phones.size}`);

  // 4. Lesquels ne sont NULLE PART dans mysql_invoices_all ?
  const notInInv = await query(
    `SELECT phone
     FROM UNNEST($1::text[]) AS phone
     WHERE phone NOT IN (
       SELECT REGEXP_REPLACE(telephone, '[^0-9]', '', 'g')
         FROM mysql_invoices_all
        WHERE telephone IS NOT NULL
     )`,
    [phoneArr]
  );
  console.log(`\n📊 Absents de mysql_invoices_all : ${notInInv.rowCount} numéros`);
  if (notInInv.rowCount > 0) {
    console.log(`   Échantillon (5) :`);
    notInInv.rows.slice(0, 5).forEach(r => console.log(`     ${r.phone}`));
  }

  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
