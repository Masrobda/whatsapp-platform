'use strict';
require('dotenv').config();
const { flushTrackBatch } = require('../services/pay-invoice.service');
const logger = require('../utils/logger');

async function tick() {
  try {
    const n = await flushTrackBatch(100);
    if (n > 0) logger.info(`[PAY-FLUSH] ${n} clics écrits en PG`);
  } catch (e) {
    logger.error('[PAY-FLUSH] ' + e.message);
  }
}

tick();
setInterval(tick, 15000);
