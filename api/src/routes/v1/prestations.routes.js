'use strict';
/**
 * Routes du module prestations — version Fastify
 * Montage : fastify.register(prestationsRoutes, { prefix: '/prestations' });
 *
 * Auth : identique à order.routes.js
 *   - authenticateJWT       (middlewares/auth.middleware)
 *   - requireRole / ROLES   (middlewares/role.middleware)
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { query } = require('../../config/database');
const svc = require('../../services/prestations.service');
const { authenticateJWT } = require('../../middlewares/auth.middleware');
const { requireRole, ROLES } = require('../../middlewares/role.middleware');

const MEDIA = process.env.MEDIA_PATH || '/var/www/numericexport/media';

module.exports = async function prestationsRoutes(fastify) {
  // ────────────────────────────────────────────────
  // Multipart scopé à ce plugin (upload PDF)
  // ────────────────────────────────────────────────
  if (!fastify.hasContentTypeParser('multipart')) {
    fastify.log.error(
      '[prestations] @fastify/multipart n\'est PAS enregistré globalement — ' +
      'l\'upload de PDF (/prestations/:id/documents) échouera.'
    );
  }

  // ────────────────────────────────────────────────
  // Gestionnaire d'erreurs local
  // ────────────────────────────────────────────────
  fastify.setErrorHandler((e, request, reply) => {
    if (e.code === 'FST_REQ_FILE_TOO_LARGE' || e.statusCode === 413) {
      return reply.code(413).send({
        success: false,
        code: 'FILE_TOO_LARGE',
        message: 'Fichier trop volumineux (15 Mo max)',
      });
    }
    if (!e.statusCode) fastify.log.error({ err: e }, '[prestations]');
    reply.code(e.statusCode || 500).send({
      success: false,
      code: e.code || 'SERVER_ERROR',
      message: e.message,
    });
  });

  const uid = (request) =>
    (request.user && (request.user.id || request.user.userId)) || null;

  // ================================================================
  // ROUTE PUBLIQUE (pas d'auth) — consultation via lien WhatsApp
  // ================================================================
  fastify.get('/reports/public/:token', {
    schema: {
      description: 'Consulter un rapport prestations via son lien public (token)',
      tags: ['Prestations - Public'],
      params: {
        type: 'object',
        required: ['token'],
        properties: { token: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    const { rows: [r] } = await query(
      `SELECT pdf_path FROM prestation_reports WHERE public_token = $1`,
      [request.params.token]
    );
    if (!r) {
      return reply.code(404).send({ success: false, message: 'Rapport introuvable' });
    }
    reply.type('application/pdf');
    return reply.send(fs.createReadStream(path.join(MEDIA, r.pdf_path)));
  });

  // ================================================================
  // RÉFÉRENTIELS
  // ================================================================
  fastify.get('/clients', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Lister les clients actifs pour les prestations',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const { rows } = await query(
      `SELECT id, company_name, email, phone
         FROM clients
        WHERE is_active = true
        ORDER BY company_name NULLS LAST`
    );
    return { success: true, clients: rows };
  });

  // ================================================================
  // FNC-01 / FNC-03 / FNC-04
  // ================================================================
  fastify.get('/', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Lister les prestations (filtres + pagination)',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          page:         { type: 'integer', default: 1 },
          limit:        { type: 'integer', default: 20 },
          status:       { type: 'string' },
          client_id:    { type: 'string', format: 'uuid' },
          start_date:   { type: 'string', format: 'date' },
          end_date:     { type: 'string', format: 'date' },
        },
      },
    },
  }, async (request) => ({
    success: true,
    ...(await svc.listOrders(request.query)),
  }));

  fastify.get('/export', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Exporter les prestations en CSV',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const csv = await svc.exportCSV(request.query);
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="prestations_${p(d.getDate())}_${p(d.getMonth() + 1)}_${d.getFullYear()}.csv"`
      );
    return reply.send(csv);
  });

  fastify.get('/analytics', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Statistiques / analytics des prestations',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => ({
    success: true,
    ...(await svc.analytics(request.query)),
  }));

  // ================================================================
  // FNC-02 : rapports hebdomadaires
  // ================================================================
  fastify.get('/reports', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Lister les rapports générés',
      tags: ['Prestations - Reports'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: { client_id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => {
    const p = [];
    let w = '';
    if (request.query.client_id) {
      p.push(request.query.client_id);
      w = 'WHERE r.client_id = $1';
    }
    const { rows } = await query(
      `SELECT r.id, r.client_id, c.company_name,
              r.period_start::text AS period_start,
              r.period_end::text   AS period_end,
              r.summary->>'in_progress' AS in_progress,
              r.summary->>'delivered'   AS delivered,
              r.summary->>'collected'   AS collected,
              r.pdf_path, r.public_token, r.channels_sent, r.sent_at, r.created_at
         FROM prestation_reports r
         JOIN clients c ON c.id = r.client_id
         ${w}
        ORDER BY r.created_at DESC
        LIMIT 50`,
      p
    );
    return { success: true, reports: rows };
  });

  fastify.post('/reports/generate', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Générer un rapport pour un client sur une période',
      tags: ['Prestations - Reports'],
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['client_id', 'start', 'end'],
        properties: {
          client_id: { type: 'string', format: 'uuid' },
          start:     { type: 'string', format: 'date' },
          end:       { type: 'string', format: 'date' },
        },
      },
    },
  }, async (request, reply) => {
    const { client_id, start, end } = request.body || {};
    if (!client_id || !start || !end) {
      return reply.code(400).send({
        success: false,
        message: 'client_id, start, end requis',
      });
    }
    return { success: true, report: await svc.buildReport(client_id, start, end) };
  });

  fastify.post('/reports/:id/send', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Envoyer un rapport (email / WhatsApp)',
      tags: ['Prestations - Reports'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    ...(await svc.sendReport(request.params.id, request.body || {})),
  }));

  fastify.get('/reports/:id/preview', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Prévisualiser l\'email du rapport',
      tags: ['Prestations - Reports'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const html = await svc.previewReportEmail(request.params.id);
    return reply.type('text/html').send(html);
  });

  // ───── Planifications ─────
  fastify.get('/report-schedules', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Lister les planifications de rapports',
      tags: ['Prestations - Schedules'],
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const { rows } = await query(
      `SELECT s.*, c.company_name
         FROM prestation_report_schedules s
         JOIN clients c ON c.id = s.client_id
        ORDER BY s.created_at DESC`
    );
    return { success: true, schedules: rows };
  });

  fastify.post('/report-schedules', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Créer une planification de rapport',
      tags: ['Prestations - Schedules'],
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['client_id'],
        properties: {
          client_id:        { type: 'string', format: 'uuid' },
          weekday:          { type: 'integer', minimum: 0, maximum: 6, default: 1 },
          hour:             { type: 'integer', minimum: 0, maximum: 23, default: 8 },
          channels:         { type: 'array', items: { type: 'string' }, default: ['email'] },
          emails:           { type: 'array', items: { type: 'string' }, default: [] },
          whatsapp_numbers: { type: 'array', items: { type: 'string' }, default: [] },
        },
      },
    },
  }, async (request) => {
    const b = request.body || {};
    const { rows: [s] } = await query(
      `INSERT INTO prestation_report_schedules
         (client_id, weekday, hour, channels, emails, whatsapp_numbers)
       VALUES ($1,$2,$3,$4::text[],$5::text[],$6::text[])
       RETURNING *`,
      [
        b.client_id,
        b.weekday ?? 1,
        b.hour ?? 8,
        b.channels || ['email'],
        b.emails || [],
        b.whatsapp_numbers || [],
      ]
    );
    return { success: true, schedule: s };
  });

  fastify.delete('/report-schedules/:id', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Supprimer une planification de rapport',
      tags: ['Prestations - Schedules'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => {
    await query(`DELETE FROM prestation_report_schedules WHERE id = $1`, [
      request.params.id,
    ]);
    return { success: true };
  });

  // ───── Plans automatiques ─────
  fastify.get('/auto-plans', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Lister les plans automatiques',
      tags: ['Prestations - Auto Plans'],
      security: [{ bearerAuth: [] }],
    },
  }, async () => {
    const { rows } = await query(
      `SELECT p.*, c.company_name
         FROM prestation_auto_plans p
         JOIN clients c ON c.id = p.client_id
        ORDER BY p.created_at DESC`
    );
    return { success: true, plans: rows };
  });

  fastify.post('/auto-plans', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Créer un plan automatique',
      tags: ['Prestations - Auto Plans'],
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        required: ['client_id', 'title'],
        properties: {
          client_id:    { type: 'string', format: 'uuid' },
          account_ids:  { type: 'array', items: { type: 'string', format: 'uuid' }, default: [] },
          title:        { type: 'string' },
          day_of_month: { type: 'integer', minimum: 1, maximum: 28, default: 6 },
          lines:        { type: 'array' },
          vat_rate:     { type: 'number', default: 19.25 },
          billing_mode: { type: 'string', enum: ['combined', 'separate'], default: 'combined' },
          auto_issue:   { type: 'boolean', default: false },
        },
      },
    },
  }, async (request) => {
    const b = request.body || {};
    const { rows: [p] } = await query(
      `INSERT INTO prestation_auto_plans
         (client_id, account_ids, title, day_of_month, lines, vat_rate, billing_mode, auto_issue)
       VALUES ($1,$2::uuid[],$3,$4,$5::jsonb,$6,$7,$8)
       RETURNING *`,
      [
        b.client_id,
        b.account_ids || [],
        b.title,
        b.day_of_month || 6,
        JSON.stringify(b.lines || []),
        b.vat_rate ?? 19.25,
        b.billing_mode || 'combined',
        !!b.auto_issue,
      ]
    );
    return { success: true, plan: p };
  });

  fastify.post('/auto-plans/:id/run', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Exécuter immédiatement un plan automatique (test)',
      tags: ['Prestations - Auto Plans'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const { rows: [p] } = await query(
      `SELECT * FROM prestation_auto_plans WHERE id = $1`,
      [request.params.id]
    );
    if (!p) {
      return reply.code(404).send({ success: false, message: 'Plan introuvable' });
    }
    return { success: true, order: await svc.runPlan(p) };
  });

  fastify.patch('/auto-plans/:id', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Activer / désactiver un plan automatique',
      tags: ['Prestations - Auto Plans'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
      body: {
        type: 'object',
        properties: { active: { type: 'boolean' } },
      },
    },
  }, async (request) => {
    await query(
      `UPDATE prestation_auto_plans SET active = COALESCE($2, active) WHERE id = $1`,
      [request.params.id, request.body?.active ?? null]
    );
    return { success: true };
  });

  fastify.delete('/auto-plans/:id', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Supprimer un plan automatique',
      tags: ['Prestations - Auto Plans'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => {
    await query(`DELETE FROM prestation_auto_plans WHERE id = $1`, [
      request.params.id,
    ]);
    return { success: true };
  });

  // ================================================================
  // FACTURES
  // ================================================================
  fastify.post('/invoices/:invoiceId/send', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Envoyer une facture par email',
      tags: ['Prestations - Invoices'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['invoiceId'],
        properties: { invoiceId: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    ...(await svc.sendInvoiceEmail(request.params.invoiceId)),
  }));

  // ================================================================
  // LIGNES
  // ================================================================
  fastify.patch('/lines/:lineId', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Mettre à jour une ligne de prestation',
      tags: ['Prestations - Lines'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['lineId'],
        properties: { lineId: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    order: await svc.updateLine(request.params.lineId, request.body || {}),
  }));

  fastify.delete('/lines/:lineId', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Supprimer une ligne de prestation',
      tags: ['Prestations - Lines'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['lineId'],
        properties: { lineId: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    order: await svc.removeLine(request.params.lineId),
  }));

  // ================================================================
  // COMMANDES
  // ================================================================
  fastify.post('/', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Créer une commande de prestation',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const order = await svc.createOrder(request.body || {}, uid(request));
    return reply.code(201).send({ success: true, order });
  });

  fastify.get('/:id', {
    preHandler: [authenticateJWT],
    schema: {
      description: 'Récupérer une commande de prestation',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    order: await svc.getOrder(request.params.id),
  }));

  fastify.patch('/:id', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Mettre à jour une commande de prestation',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => ({
    success: true,
    order: await svc.updateOrder(request.params.id, request.body || {}),
  }));

  fastify.post('/:id/sync', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Synchroniser une commande de prestation',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request) => {
    await svc.syncOrder(request.params.id);
    return { success: true, order: await svc.getOrder(request.params.id) };
  });

  fastify.post('/:id/status', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Changer le statut d\'une commande de prestation',
      tags: ['Prestations'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
      body: {
        type: 'object',
        required: ['status'],
        properties: { status: { type: 'string' } },
      },
    },
  }, async (request) => ({
    success: true,
    order: await svc.changeStatus(
      request.params.id,
      request.body?.status,
      uid(request),
      request.body || {}
    ),
  }));

  fastify.post('/:id/lines', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Ajouter une ligne à une commande',
      tags: ['Prestations - Lines'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const order = await svc.addLine(request.params.id, request.body || {});
    return reply.code(201).send({ success: true, order });
  });

  fastify.post('/:id/payments', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Enregistrer un paiement',
      tags: ['Prestations - Payments'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const order = await svc.addPayment(
      request.params.id,
      request.body || {},
      uid(request)
    );
    return reply.code(201).send({ success: true, order });
  });

  fastify.post('/:id/invoices', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Générer les factures d\'une commande de prestation',
      tags: ['Prestations - Invoices'],
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const invoices = await svc.generateInvoices(
      request.params.id,
      request.body || {},
      uid(request)
    );
    return reply.code(201).send({ success: true, invoices });
  });

  // ───── Upload BC / PV (PDF) ─────
  fastify.post('/:id/documents', {
    preHandler: [authenticateJWT, requireRole(ROLES.ADMIN, ROLES.SECRETARY, ROLES.COMMERCIAL, ROLES.FINANCIAL_MANAGER)],
    schema: {
      description: 'Uploader un document PDF (BC / PV) pour une commande',
      tags: ['Prestations - Documents'],
      security: [{ bearerAuth: [] }],
      consumes: ['multipart/form-data'],
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  }, async (request, reply) => {
    const data = await request.file();
    if (!data) {
      return reply.code(400).send({ success: false, message: 'Fichier PDF requis' });
    }
    if (data.mimetype !== 'application/pdf') {
      return reply.code(400).send({ success: false, message: 'Seuls les PDF sont acceptés' });
    }

    const docDir = path.join(MEDIA, 'prestations', 'docs');
    fs.mkdirSync(docDir, { recursive: true });

    const safeName = `${Date.now()}_${data.filename.replace(/[^\w.\-]/g, '_')}`;
    const absPath = path.join(docDir, safeName);

    try {
      await pipeline(data.file, fs.createWriteStream(absPath));
    } catch (e) {
      try { fs.unlinkSync(absPath); } catch { /* ignore */ }
      throw e;
    }

    const rawDocType =
      (data.fields && data.fields.doc_type && data.fields.doc_type.value) ??
      request.body?.doc_type;
    const docType = ['bc', 'pv'].includes(rawDocType) ? rawDocType : 'autre';

    const rel = `prestations/docs/${safeName}`;
    await query(
      `INSERT INTO prestation_documents
         (order_id, doc_type, file_name, file_path, uploaded_by)
       VALUES ($1,$2,$3,$4,$5)`,
      [request.params.id, docType, data.filename, rel, uid(request)]
    );

    return reply.code(201).send({
      success: true,
      order: await svc.getOrder(request.params.id),
    });
  });
};
