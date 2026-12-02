// src/routes/v1/import.routes.js
// À enregistrer dans api/src/routes/v1/index.js avec le préfixe /imports
const { authenticateJWT } = require('../../middlewares/auth.middleware');
const svc = require('../../services/import.service');

const httpError = (statusCode, code, message) => ({ statusCode, code, message });

/**
 * Aligné sur campaign.controller.js :
 *   - non-admin  → request.user.id EST le clientId (convention interne du projet)
 *   - admin      → n'a pas de client propre : doit cibler un client via ?clientId=... ou body.clientId
 */
function getAuth(request) {
  const u = request.user || {};
  const isAdmin = u.role === 'admin';

  const clientId = isAdmin
    ? (request.query?.clientId ||
       request.body?.clientId ||
       request.query?.client_id ||
       request.body?.client_id)
    : u.id;

  const userId = u.id || u.userId || u.sub;

  if (!clientId) {
    throw httpError(403, 'CLIENT_REQUIRED', 'Compte client requis');
  }

  return { clientId, userId };
}

const handle = (fn) => async (request, reply) => {
  try {
    return await fn(request, reply);
  } catch (e) {
    const status = e.statusCode || 500;
    if (status >= 500) request.log.error(e);
    return reply.code(status).send({
      success: false,
      code: e.code || 'INTERNAL_ERROR',
      message: status >= 500 ? 'Erreur interne, réessayez' : (e.message || 'Erreur'),
    });
  }
};

async function importRoutes(fastify) {
  // Multipart : enregistrer une seule fois. On vérifie d'abord le décorateur `file`
  // (hasContentTypeParser ne suffit pas toujours selon l'ordre d'enregistrement).
  if (!fastify.hasRequestDecorator('file')) {
    await fastify.register(require('@fastify/multipart'), {
      limits: {
        fileSize: svc.MAX_FILE_BYTES,
        files: 1,
        fields: 10,
      },
      throwFileSizeLimit: false, // on gère nous-mêmes via file.file.truncated
    });
  }

  const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } };
  const pre = { preHandler: [authenticateJWT] };

  // 1. Envoi du fichier (streaming vers le disque, réponse = colonnes + aperçu)
  fastify.post('/upload', pre, handle(async (request) => {
    const { clientId, userId } = getAuth(request);
    const file = await request.file({ limits: { fileSize: svc.MAX_FILE_BYTES } });
    if (!file) throw httpError(400, 'FILE_REQUIRED', 'Aucun fichier reçu');

    const ALLOWED_MIMES = new Set(['text/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream']);
    if (file.mimetype && !ALLOWED_MIMES.has(file.mimetype)) {
      throw httpError(415, 'INVALID_MIME', 'Le fichier ne semble pas être un CSV.');
    }

    const result = await svc.createBatchFromUpload(clientId, userId, file.file, file.filename);
    return { success: true, ...result };
  }));

  // Aide au choix du template (nombre de variables du corps)
  fastify.get('/template-info', {
    ...pre,
    schema: { querystring: { type: 'object', properties: { name: { type: 'string' } } } },
  }, handle(async (request) => {
    getAuth(request); // vérifie juste que le user est authentifié et rattaché à un client
    return { success: true, ...(await svc.getTemplateInfo(request.query.name)) };
  }));

  // 2. Démarrage du traitement avec le mapping choisi
  fastify.post('/:id/start', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId, userId } = getAuth(request);
    return svc.startImport(clientId, userId, request.params.id, request.body || {});
  }));

  // 3. Suivi
  fastify.get('/', {
    ...pre,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          limit: { type: 'integer' },
          clientId: { type: 'string', format: 'uuid' }, // utile pour un admin
        },
      },
    },
  }, handle(async (request) => {
    const { clientId } = getAuth(request);
    return svc.listBatches(clientId, request.query);
  }));

  fastify.get('/:id', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId } = getAuth(request);
    return svc.getBatch(clientId, request.params.id);
  }));

  // 4. Contrôle
  fastify.post('/:id/cancel', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId } = getAuth(request);
    return svc.cancelBatch(clientId, request.params.id);
  }));

  fastify.post('/:id/retry', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId } = getAuth(request);
    return svc.retryBatch(clientId, request.params.id);
  }));

  fastify.post('/:id/launch', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId, userId } = getAuth(request);
    return svc.launchBatchCampaigns(clientId, userId, request.params.id, request.body || {});
  }));

  fastify.delete('/:id', { ...pre, schema: { params: idParams } }, handle(async (request) => {
    const { clientId } = getAuth(request);
    return svc.deleteBatch(clientId, request.params.id);
  }));
}

module.exports = importRoutes;
