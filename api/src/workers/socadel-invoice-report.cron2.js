// api/src/workers/socadel-invoice-report.cron.js
// Cron Top Management - ne pas modifier la logique d'envoi, seul le service a changé
'use strict';

const fs = require('fs');
const logger = require('../utils/logger');
const {
  sendInvoiceReportEmail,
  buildReportData,
  buildReportHtml,
  backfillHistory,
} = require('../services/socadel-invoice-report.service2');

const HOUR_UTC = parseInt(process.env.SOCADEL_INVOICE_REPORT_HOUR_UTC || '6', 10);
const FINAL_DAY = parseInt(process.env.SOCADEL_INVOICE_FINAL_DAY || '5', 10);
const FINAL_HOUR_UTC = parseInt(process.env.SOCADEL_INVOICE_FINAL_HOUR_UTC || '20', 10);
const WATCHDOG_MS = parseInt(process.env.SOCADEL_INVOICE_REPORT_WATCHDOG_MS || '300000', 10);

async function runOnce({ final = false } = {}) {
  logger.info(`[SOCADEL-INVOICE] Début génération${final ? ' (FINAL — clôture)' : ''}…`);
  const result = await sendInvoiceReportEmail({ final });
  logger.info('[SOCADEL-INVOICE] Terminé OK ' + JSON.stringify(result));
  return result;
}
async function runDry() {
  logger.info('[SOCADEL-INVOICE] Mode DRY (aucun email envoyé, aucun archivage)');
  const final = process.env.REPORT_FINAL === '1';
  const data = await buildReportData({ final });
  const emailHtml = buildReportHtml(data);
  const fullHtml = buildReportHtml(data, { full: true });
  fs.writeFileSync('/tmp/socadel-invoice-report-email.html', emailHtml, 'utf8');
  fs.writeFileSync('/tmp/socadel-invoice-report-full.html', fullHtml, 'utf8');
  const res = {
    cycle: `${data.cycle}/${data.annee}`,
    period: data.period,
    jour_cycle: `${data.cycleDay}/${data.cycleLength}`,
    reference_m1: data.history && data.history.ref ? `${data.history.ref.type} ${data.history.ref.period}` : 'aucune (historique en cours de constitution)',
    clotures_en_historique: data.history ? data.history.finals.length : 0,
    email_html: '/tmp/socadel-invoice-report-email.html',
    email_bytes: emailHtml.length,
    full_html: '/tmp/socadel-invoice-report-full.html',
    full_bytes: fullHtml.length,
    total: data.global.total,
    montant_global: data.global.montant,
    valides: data.global.valides,
    distribuees: data.global.distribuees,
    tx_succes: data.global.tx_succes,
    montant_distribue: data.global.montant_distribue,
    non_distribuees: data.global.non_distribuees,
    montant_non_distribue: data.global.montant_non_distribue,
    payees: data.global.payees,
    montant_paye: data.global.montant_paye,
    tx_paiement: data.global.tx_paiement,
    tx_recouv: data.global.tx_recouv,
    tx_recouv_global: data.global.tx_recouv_global,
  };
  logger.info('[SOCADEL-INVOICE] DRY OK ' + JSON.stringify(res));
  return res;
}
async function runBackfill() {
  logger.info('[SOCADEL-INVOICE] Reconstitution de l’historique des clôtures passées…');
  const res = await backfillHistory();
  logger.info('[SOCADEL-INVOICE] Historique reconstitué ' + JSON.stringify(res));
  return res;
}

if (process.env.REPORT_RUN_NOW === '1') {
  process.on('unhandledRejection', (e) => console.error('[SOCADEL-INVOICE] unhandledRejection', e));
  process.on('uncaughtException', (e) => { console.error('[SOCADEL-INVOICE] uncaughtException', e); process.exit(1); });
  setTimeout(() => { console.error(`[SOCADEL-INVOICE] WATCHDOG: aucune fin après ${WATCHDOG_MS}ms → arrêt forcé`); process.exit(2); }, WATCHDOG_MS).unref();
  const job =
    process.env.REPORT_BACKFILL === '1' ? runBackfill
    : process.env.REPORT_DRY === '1' ? runDry
    : () => runOnce({ final: process.env.REPORT_FINAL === '1' });
  job()
    .then((r) => { console.error('[SOCADEL-INVOICE] OK ' + JSON.stringify(r)); process.exitCode = 0; })
    .catch((err) => { logger.error('[SOCADEL-INVOICE] ÉCHEC: ' + (err && err.message)); console.error(err); process.exitCode = 1; })
    .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref());
} else {
  let running = false;
  let lastRunDay = null;
  let lastFinalDay = null;
  setInterval(async () => {
    const now = new Date();
    if (running || now.getUTCMinutes() > 5) return;
    const day = now.toISOString().slice(0, 10);
    const isFinalSlot = now.getUTCDate() === FINAL_DAY && now.getUTCHours() === FINAL_HOUR_UTC;
    const isDailySlot = now.getUTCHours() === HOUR_UTC;
    if (!(isFinalSlot && lastFinalDay !== day) && !(isDailySlot && lastRunDay !== day)) return;
    running = true;
    try {
      if (isFinalSlot && lastFinalDay !== day) { await runOnce({ final: true }); lastFinalDay = day; }
      else { await runOnce({ final: false }); lastRunDay = day; }
    } catch (err) {
      logger.error('[SOCADEL-INVOICE] Échec cron (nouvelle tentative à la minute suivante): ' + err.message);
    } finally { running = false; }
  }, 60 * 1000);
  logger.info(`[SOCADEL-INVOICE] Cron démarré : quotidien ${HOUR_UTC}h UTC · final le ${FINAL_DAY} à ${FINAL_HOUR_UTC}h UTC`);
}
