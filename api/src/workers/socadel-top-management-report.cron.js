// api/src/workers/socadel-top-management-report.cron.js
'use strict';

const fs = require('fs');
const logger = require('../utils/logger');
const { sendTopReportEmail, buildTopReportData, buildTopReportHtml } = require('../services/socadel-top-management-report.service');

const HOUR_UTC = parseInt(process.env.SOCADEL_TOP_REPORT_HOUR_UTC || '7', 10); // 07 UTC = 08h Douala
const FINAL_DAY = parseInt(process.env.SOCADEL_TOP_FINAL_DAY || '5', 10);
const FINAL_HOUR_UTC = parseInt(process.env.SOCADEL_TOP_FINAL_HOUR_UTC || '16', 10);
const WATCHDOG_MS = parseInt(process.env.SOCADEL_TOP_REPORT_WATCHDOG_MS || '300000', 10);

async function runOnce({ final = false } = {}) {
  logger.info(`[SOCADEL-TOP] Génération${final ? ' FINALE' : ''}…`);
  const r = await sendTopReportEmail({ final });
  logger.info('[SOCADEL-TOP] OK ' + JSON.stringify(r));
  return r;
}
async function runDry() {
  const final = process.env.REPORT_FINAL === '1';
  const data = await buildTopReportData({ final });
  const html = buildTopReportHtml(data);
  fs.writeFileSync('/tmp/socadel-top-report.html', html, 'utf8');
  const res = {
    cycle: `${data.cycle}/${data.annee}`, period: data.period, jour_cycle: `${data.cycleDay}/${data.cycleLength}`,
    total: data.global.total, distribuees: data.global.distribuees,
    tx_distribution: data.global.tx_distribution, tx_recouv: data.global.tx_recouv,
    objectif_ecart: data.objectif.ecartFactures,
    html: '/tmp/socadel-top-report.html', bytes: html.length,
  };
  logger.info('[SOCADEL-TOP] DRY OK ' + JSON.stringify(res));
  return res;
}

if (process.env.REPORT_RUN_NOW === '1') {
  process.on('unhandledRejection', (e) => console.error('[SOCADEL-TOP] unhandledRejection', e));
  process.on('uncaughtException', (e) => { console.error('[SOCADEL-TOP] uncaughtException', e); process.exit(1); });
  setTimeout(() => { console.error(`[SOCADEL-TOP] WATCHDOG ${WATCHDOG_MS}ms`); process.exit(2); }, WATCHDOG_MS).unref();

  const job = process.env.REPORT_DRY === '1' ? runDry
    : () => runOnce({ final: process.env.REPORT_FINAL === '1' });
  job()
    .then((r) => { console.error('[SOCADEL-TOP] OK ' + JSON.stringify(r)); process.exitCode = 0; })
    .catch((err) => { logger.error('[SOCADEL-TOP] ÉCHEC: ' + (err && err.message)); console.error(err); process.exitCode = 1; })
    .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref());
} else {
  let running = false, lastRunDay = null, lastFinalDay = null;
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
    } catch (err) { logger.error('[SOCADEL-TOP] Échec cron: ' + err.message); }
    finally { running = false; }
  }, 60 * 1000);
  logger.info(`[SOCADEL-TOP] Cron démarré : quotidien ${HOUR_UTC}h UTC · final le ${FINAL_DAY} à ${FINAL_HOUR_UTC}h UTC`);
}
