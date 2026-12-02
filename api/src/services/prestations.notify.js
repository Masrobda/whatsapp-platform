'use strict';
/**
 * Envoi d'emails du module prestations — réutilise le transporteur SMTP existant (email.service.js).
 * Emplacement : api/src/services/prestations.notify.js
 * Aucune notification WhatsApp : tout passe par email.
 */
const emailService = require('./email.service');

async function sendEmail({ to, cc, subject, html, text, attachments = [] }) {
  return emailService.transporter.sendMail({
    from: process.env.EMAIL_FROM,
    to, cc, subject, html, text, attachments,
  });
}

module.exports = { sendEmail };
