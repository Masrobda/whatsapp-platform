// api/src/workers/socadel-ca-report.cron.js
// Rapport décisionnel « Direction commerciale » : CA distribué par WhatsApp (objectif 80 % du CA postpaid BT)
'use strict';

const fs = require('fs');
const logger = require('../utils/logger');
const { sendCaReportEmail, buildCaReportData, buildCaReportHtml } = require('../services/socadel-ca-report.service');

// Quotidien : 06h10 UTC = 07h10 Douala (décalé de 10 min pour passer après le rapport détaillé et sa synchronisation)
const HOUR_UTC = parseInt(process.env.SOCADEL_CA_REPORT_HOUR_UTC || '6', 10);
const MINUTE_UTC = parseInt(process.env.SOCADEL_CA_REPORT_MINUTE_UTC || '10', 10);
// FINAL de clôture : le 5 à 17h10 Douala = 16h10 UTC
const FINAL_DAY = parseInt(process.env.SOCADEL_CA_FINAL_DAY || '5', 10);
const FINAL_HOUR_UTC = parseInt(process.env.SOCADEL_CA_FINAL_HOUR_UTC || '20', 10);
const WATCHDOG_MS = parseInt(process.env.SOCADEL_CA_REPORT_WATCHDOG_MS || '300000', 10);

async function runOnce({ final = false } = {}) {
  logger.info(`[SOCADEL-CA] Début génération${final ? ' (FINAL — clôture)' : ''}…`);
  const result = await sendCaReportEmail({ final });
  logger.info('[SOCADEL-CA] Terminé OK ' + JSON.stringify(result));
  return result;
}

async function runDry() {
  logger.info('[SOCADEL-CA] Mode DRY (aucun email envoyé, aucun archivage)');
  const data = await buildCaReportData({ final: process.env.REPORT_FINAL === '1' });
  const html = buildCaReportHtml(data);
  fs.writeFileSync('/tmp/socadel-ca-report.html', html, 'utf8');
  const res = {
    cycle: `${data.cycle}/${data.annee}`,
    jour_cycle: `${data.cycleDay}/${data.cycleLength}`,
    ca_bt_distribue_pct: data.ca.bt.pct,
    ca_tous_clients_distribue_pct: data.ca.all.pct,
    html: '/tmp/socadel-ca-report.html',
    bytes: html.length,
  };
  logger.info('[SOCADEL-CA] DRY OK ' + JSON.stringify(res));
  return res;
}

if (process.env.REPORT_RUN_NOW === '1') {
  process.on('unhandledRejection', (e) => console.error('[SOCADEL-CA] unhandledRejection', e));
  process.on('uncaughtException', (e) => {
    console.error('[SOCADEL-CA] uncaughtException', e);
    process.exit(1);
  });
  setTimeout(() => {
    console.error(`[SOCADEL-CA] WATCHDOG: aucune fin après ${WATCHDOG_MS}ms → arrêt forcé`);
    process.exit(2);
  }, WATCHDOG_MS).unref();

  // REPORT_DRY=1   : génère le HTML sans envoyer ni archiver
  // REPORT_FINAL=1 : envoie le rapport final de clôture et archive la photo
  const job = process.env.REPORT_DRY === '1' ? runDry : () => runOnce({ final: process.env.REPORT_FINAL === '1' });
  job()
    .then((r) => {
      console.error('[SOCADEL-CA] OK ' + JSON.stringify(r));
      process.exitCode = 0;
    })
    .catch((err) => {
      logger.error('[SOCADEL-CA] ÉCHEC: ' + (err && err.message));
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref());
} else {
  // Garde-fou : sans REPORT_RUN_NOW=1 le planificateur démarre et attend l'heure
  if (['REPORT_DRY', 'REPORT_FINAL'].some((k) => process.env[k] === '1')) {
    console.error('[SOCADEL-CA] REPORT_DRY / REPORT_FINAL nécessitent REPORT_RUN_NOW=1 → arrêt.');
    process.exit(1);
  }
  let running = false;
  let lastRunDay = null;
  let lastFinalDay = null;
  setInterval(async () => {
    const now = new Date();
    const m = now.getUTCMinutes();
    if (running || m < MINUTE_UTC || m > MINUTE_UTC + 5) return;
    const day = now.toISOString().slice(0, 10);
    const isFinalSlot = now.getUTCDate() === FINAL_DAY && now.getUTCHours() === FINAL_HOUR_UTC && lastFinalDay !== day;
    const isDailySlot = now.getUTCHours() === HOUR_UTC && lastRunDay !== day;
    if (!isFinalSlot && !isDailySlot) return;
    running = true;
    try {
      if (isFinalSlot) {
        await runOnce({ final: true });
        lastFinalDay = day;
      } else {
        await runOnce({ final: false });
        lastRunDay = day;
      }
    } catch (err) {
      logger.error('[SOCADEL-CA] Échec cron (nouvelle tentative à la minute suivante): ' + err.message);
    } finally {
      running = false;
    }
  }, 60 * 1000);
  logger.info(`[SOCADEL-CA] Cron démarré : quotidien ${HOUR_UTC}h${pad2(MINUTE_UTC)} UTC · final le ${FINAL_DAY} à ${FINAL_HOUR_UTC}h${pad2(MINUTE_UTC)} UTC`);
}
function pad2(n) {
  return String(n).padStart(2, '0');
}
