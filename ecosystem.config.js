module.exports = {
  apps: [
    // 1. VITRINE (Next.js)
    {
  name: 'nextltd-vitrine',
  cwd: '/var/www/numericexport/vitrine',
  script: 'node_modules/next/dist/bin/next',
  args: 'start',
  instances: 1,
  exec_mode: 'fork',
  autorestart: true,
  max_memory_restart: '800M',
  env: {
    NODE_ENV: 'production',
    PORT: 3000,
    HOME: '/var/www/numericexport'
  }
},

    // 2. API PRINCIPALE - 2 instances en cluster
    {
      name: 'nextltd-api',
      cwd: '/var/www/numericexport/api',
      script: 'src/index.js',
      instances: 2,
      exec_mode: 'cluster',
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        PORT: 3001,
        HOME: '/var/www/numericexport'
      }
    },

    // 3. LEGACY WORKERS
    {
      name: 'legacy-workers',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/start.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '400M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 4. WORKER WHATSAPP UNIVERSEL
    {
      name: 'whatsapp-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/whatsapp.worker.universal.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '800M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 4bis. SESSION WORKER
    {
      name: 'session-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/session.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 4ter. CHATBOT WORKER
    {
      name: 'chatbot-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/chatbot.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '800M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 4quater. WORKER DE DISPATCH DE CAMPAGNE
    {
      name: 'campaign-dispatch-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/campaign-dispatch.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '800M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 4quinquies. IMPORT WORKER
    {
      name: 'import-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/import.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport',
        IMPORT_WORKER_CONCURRENCY: '1',
        // IMPORT_DIR: '/var/www/numericexport/api/storage/imports',   // optionnel
      },
    },

    // 6. CAMPAIGN CRON
    {
      name: 'campaign-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/campaign.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '400M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 7. STATS WORKER
    {
      name: 'stats-worker',
      cwd: '/var/www/numericexport/api',
      script: 'worker-stats.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '400M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 8. CRONS DE NETTOYAGE
    {
      name: 'storage-cleaner',
      cwd: '/var/www/numericexport/api',
      script: 'src/cron/storage-cleaner.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 0 * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },
    {
      name: 'cron-clean-messages',
      cwd: '/var/www/numericexport/api',
      script: 'src/cron/clean-old-messages.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 4 * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 9. DASHBOARD (Next.js)
    {
      name: 'nextltd-dashboard',
      cwd: '/var/www/numericexport/dashboard',
      script: 'node_modules/next/dist/bin/next',
      args: 'start -p 3003',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '800M',
      env: {
        NODE_ENV: 'production',
        PORT: 3003,
        HOME: '/var/www/numericexport'
      }
    },

    // 11. WORKER SOCADEL CSV IMPORT
    {
      name: 'socadel-csv-worker',
      cwd: '/var/www/numericexport/api',
      script: 'scripts/process-socadel-csv.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 * * * *',
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    {
      name: 'push-invoices-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/push-invoices-to-socadel.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 */5 * * *',
      max_memory_restart: '400M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // SOCADEL WORKER
    {
      name: 'socadel-worker',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/socadel.worker.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '400M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // CRON SOCADEL SYNC
    {
      name: 'socadel-sync-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/socadel-sync.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    {
      name: 'bot-inactivity-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/bot-inactivity.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '200M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    {
      name: 'socadel-invoice-retry-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/socadel-invoice-retry.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport',
        SOCADEL_INVOICE_RETRY_BATCH: '40',
        SOCADEL_INVOICE_RETRY_INTERVAL_MS: '300000',
      },
    },

    // INVOICE RECONCILE CRON
    {
      name: 'invoice-reconcile-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/scripts/invoice-reconcile.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 * * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    {
      name: 'sync-invoice-phones-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/scripts/sync-invoice-phones.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      watch: false,
      cron_restart: '0 5 * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 13. ORPHAN WEBHOOK CRON
    {
      name: 'orphan-webhook-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/orphan-webhook.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '200M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // =========================================================================
    // NOUVELLES TÂCHES TRANSFÉRÉES DU CRONTAB APPS-RUNNER VERS PM2
    // =========================================================================

    // 14. NETTOYAGE INDEX MESSAGES (Tous les jours à 03h00)
      {
  name: 'db-cleanup-index-cron',
  cwd: '/var/www/numericexport',
  script: '/bin/bash',
  args: '-c "export PGPASSFILE=/var/www/numericexport/.pgpass && psql -h localhost -U nextltd_user -d nextltd_db -c \\"SELECT cleanup_message_id_index();\\""',
  instances: 1,
  exec_mode: 'fork',
  autorestart: false,
  cron_restart: '0 3 * * *',
  env: {
    HOME: '/var/www/numericexport'
  }
},

    // 15. SAUVEGARDE BASE DE DONNÉES (Tous les jours à 04h00)
    {
      name: 'db-backup-cron',
      cwd: '/var/www/numericexport',
      script: '/var/www/numericexport/backup_db.sh',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 4 * * *',
      env: {
        HOME: '/var/www/numericexport'
      }
    },

    // 16. RAPPORT QUOTIDIEN SOCADEL (Tous les jours à 07h00 et 14h00)
    {
      name: 'socadel-daily-report-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/workers/socadel-daily-report.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 7,14 * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        REPORT_RUN_NOW: '1',
        HOME: '/var/www/numericexport'
      }
    },

    // 17. DISPATCH DE FACTURES (Toutes les 15 minutes)
    {
      name: 'invoice-dispatch-cron',
      cwd: '/var/www/numericexport/api',
      script: 'src/scripts/invoice-dispatch.cron.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '*/15 * * * *',
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        HOME: '/var/www/numericexport'
      }
    },

    // 18. VÉRIFICATION WHATSAPP (Tous les jours à 10h00)
    {
      name: 'wa-verify-cron',
      cwd: '/var/www/numericexport',
      script: '/usr/local/bin/wa-verify-cron.sh',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 10 * * *',
      env: {
        HOME: '/var/www/numericexport'
      }
    },

    {
  name: 'pay-track-flush',
  cwd: '/var/www/numericexport/api',
  script: 'src/workers/pay-track-flush.cron.js',
  instances: 1,
  exec_mode: 'fork',
  autorestart: true,
  max_memory_restart: '150M',
  env: {
    NODE_ENV: 'production',
    HOME: '/var/www/numericexport',
  },
},

   // 19b. RAPPORT FINAL SOCADEL (le 5 de chaque mois à 17h Douala = 16h UTC)
{
  name: 'socadel-invoice-report-final',
  cwd: '/var/www/numericexport/api',
  script: 'src/workers/socadel-invoice-report.cron.js',
  instances: 1,
  exec_mode: 'fork',
  autorestart: false,
  cron_restart: '0 20 5 * *',      // 16h UTC, le 5 de chaque mois
  max_memory_restart: '300M',
  env: {
    NODE_ENV: 'production',
    REPORT_RUN_NOW: '1',
    REPORT_FINAL: '1',              // ← déclenche runOnce({ final: true })
    HOME: '/var/www/numericexport',
    DB_POOL_MAX: '10',
    SOCADEL_INVOICE_QUERY_TIMEOUT_MS: '300000',
    SOCADEL_INVOICE_PG_TIMEOUT_MS: '240000',
    SOCADEL_INVOICE_REPORT_WATCHDOG_MS: '300000',
  }
},


{
  name: 'socadel-invoice-report-cron2',
  cwd: '/var/www/numericexport/api',
  script: 'src/workers/socadel-invoice-report.cron2.js',
  instances: 1,
  exec_mode: 'fork',
  autorestart: false,
  cron_restart: '5 6,17 * * *',
  max_memory_restart: '300M',
  env: {
    NODE_ENV: 'production',
    REPORT_RUN_NOW: '1',
    HOME: '/var/www/numericexport',
    DB_POOL_MAX: '10',
    SOCADEL_INVOICE_QUERY_TIMEOUT_MS: '300000',
    SOCADEL_INVOICE_PG_TIMEOUT_MS: '240000',
    SOCADEL_INVOICE_REPORT_WATCHDOG_MS: '300000',
    // Optionnel : destinataires spécifiques Top Management
    // SOCADEL_INVOICE_REPORT_EMAIL_TO: 'dg@camlight.cm;dco@camlight.cm',
  }
},

  // 19. RAPPORT FACTURE SOCADEL (Tous les jours à 08h00 et 16h00)
{
  name: 'socadel-invoice-report-cron',
  cwd: '/var/www/numericexport/api',
  script: 'src/workers/socadel-invoice-report.cron.js',
  instances: 1,
  exec_mode: 'fork',
  autorestart: false,
  cron_restart: '0 8,16 * * *',
  max_memory_restart: '300M',
  env: {
    NODE_ENV: 'production',
    REPORT_RUN_NOW: '1',
    HOME: '/var/www/numericexport',
    DB_POOL_MAX: '10',
    SOCADEL_INVOICE_QUERY_TIMEOUT_MS: '300000',
    SOCADEL_INVOICE_PG_TIMEOUT_MS: '240000',
    SOCADEL_INVOICE_REPORT_WATCHDOG_MS: '300000',
  },
}  

  ]
};
