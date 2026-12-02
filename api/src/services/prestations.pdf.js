'use strict';
/**
 * PDF Facture prestations + Point hebdomadaire client (charte NEXT LTD : vert / blanc)
 * Emplacement : api/src/services/prestations.pdf.js
 * Réutilise les helpers de invoice.service.js
 */
const fs = require('fs').promises;
const path = require('path');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const { cleanTextForPDF, formatNumberForPDF, formatDateForPDF, convertNumberToWords, fileExists } = require('./invoice.service');

const C = {
  green: rgb(26 / 255, 93 / 255, 26 / 255), dark: rgb(15 / 255, 65 / 255, 15 / 255),
  light: rgb(224 / 255, 242 / 255, 233 / 255), lime: rgb(139 / 255, 195 / 255, 74 / 255),
  white: rgb(1, 1, 1), black: rgb(0, 0, 0), gray: rgb(0.6, 0.6, 0.6), grayD: rgb(0.3, 0.3, 0.3),
  border: rgb(0.85, 0.85, 0.85), bg: rgb(0.97, 0.98, 0.97), red: rgb(0.75, 0.15, 0.15), amber: rgb(0.8, 0.5, 0.05),
};
const MEDIA = process.env.MEDIA_PATH || '/var/www/numericexport/media';
const LOGO = '/var/www/numericexport/dashboard/public/logook34.png';
const W = 595.28, H = 841.89, ML = 45, MR = 45, CW = W - ML - MR;
const qty = (n) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(Number(n) || 0).replace(/[\u00A0\u202F]/g, ' ');

const PAY_LABEL = { non_paye: 'Non payé', partiel: 'Partiel', paye: 'Payé' };
const STATUS_LABEL = { commande: 'Commande établie', bc_sorti: 'BC sorti', en_cours: 'En cours', pv_sorti: 'PV sorti / Livré', paye: 'Payé' };

// ───────── helpers de dessin ─────────
async function createDoc() {
  const pdf = await PDFDocument.create();
  const f = { r: await pdf.embedFont(StandardFonts.Helvetica), b: await pdf.embedFont(StandardFonts.HelveticaBold), i: await pdf.embedFont(StandardFonts.HelveticaOblique) };
  let logo = null;
  try { if (await fileExists(LOGO)) logo = await pdf.embedPng(await fs.readFile(LOGO)); } catch (e) { /* logo optionnel */ }
  const ctx = { pdf, f, logo, page: null, y: 0 };
  newPage(ctx);
  return ctx;
}
function newPage(ctx) {
  ctx.page = ctx.pdf.addPage([W, H]);
  ctx.page.drawRectangle({ x: 0, y: H - 8, width: W, height: 8, color: C.green });
  ctx.page.drawRectangle({ x: 0, y: 0, width: W, height: 8, color: C.green });
  ctx.y = H - 40;
}
const txt = (ctx, t, x, y, size = 9, font = 'r', color = C.grayD) =>
  ctx.page.drawText(cleanTextForPDF(String(t ?? '')), { x, y, size, font: ctx.f[font], color });
const rtxt = (ctx, t, xr, y, size = 9, font = 'r', color = C.grayD) => {
  const s = cleanTextForPDF(String(t ?? ''));
  ctx.page.drawText(s, { x: xr - ctx.f[font].widthOfTextAtSize(s, size), y, size, font: ctx.f[font], color });
};
function fit(ctx, t, size, font, maxW) {
  let s = cleanTextForPDF(String(t ?? ''));
  if (ctx.f[font].widthOfTextAtSize(s, size) <= maxW) return s;
  while (s.length > 1 && ctx.f[font].widthOfTextAtSize(`${s}...`, size) > maxW) s = s.slice(0, -1);
  return `${s}...`;
}
function header(ctx, title, rightLines = []) {
  const top = H - 22;
  if (ctx.logo) ctx.page.drawImage(ctx.logo, { x: ML, y: top - 62, width: 140, height: 62 });
  else txt(ctx, 'NEXT LTD', ML, top - 35, 20, 'b', C.green);
  rtxt(ctx, title, W - MR, top - 14, 18, 'b', C.dark);
  ctx.page.drawLine({ start: { x: W - MR - 260, y: top - 22 }, end: { x: W - MR, y: top - 22 }, thickness: 2, color: C.green });
  rightLines.forEach((l, i) => rtxt(ctx, l, W - MR, top - 38 - i * 13, 9, i === 0 ? 'b' : 'r', C.grayD));
  ctx.y = top - 80;
}
function section(ctx, label) {
  if (ctx.y < 120) newPage(ctx);
  txt(ctx, label, ML, ctx.y, 10.5, 'b', C.dark);
  ctx.page.drawLine({ start: { x: ML, y: ctx.y - 4 }, end: { x: ML + 150, y: ctx.y - 4 }, thickness: 2, color: C.green });
  ctx.y -= 18;
}
function table(ctx, cols, rows, { rowH = 22 } = {}) {
  const head = () => {
    ctx.page.drawRectangle({ x: ML, y: ctx.y - 22, width: CW, height: 22, color: C.green });
    let x = ML;
    cols.forEach((c) => {
      const w = c.w * CW;
      if (c.align === 'right') rtxt(ctx, c.label, x + w - 6, ctx.y - 15, 8, 'b', C.white); else txt(ctx, c.label, x + 6, ctx.y - 15, 8, 'b', C.white);
      x += w;
    });
    ctx.y -= 22;
  };
  head();
  if (!rows.length) { txt(ctx, 'Aucune donnée sur la période', ML + 6, ctx.y - 15, 9, 'i', C.gray); ctx.y -= rowH; }
  rows.forEach((row, ri) => {
    if (ctx.y - rowH < 70) { newPage(ctx); head(); }
    if (ri % 2 === 0) ctx.page.drawRectangle({ x: ML, y: ctx.y - rowH, width: CW, height: rowH, color: C.bg });
    ctx.page.drawLine({ start: { x: ML, y: ctx.y - rowH }, end: { x: ML + CW, y: ctx.y - rowH }, thickness: 0.4, color: C.border });
    let x = ML;
    cols.forEach((c, ci) => {
      const w = c.w * CW; const cell = row[ci];
      const val = cell && typeof cell === 'object' ? cell.t : cell;
      const color = cell && typeof cell === 'object' ? cell.color : C.black;
      const s = fit(ctx, val, 8.5, c.bold ? 'b' : 'r', w - 12);
      if (c.align === 'right') rtxt(ctx, s, x + w - 6, ctx.y - 14, 8.5, c.bold ? 'b' : 'r', color); else txt(ctx, s, x + 6, ctx.y - 14, 8.5, c.bold ? 'b' : 'r', color);
      x += w;
    });
    ctx.y -= rowH;
  });
  ctx.y -= 10;
}
function finish(ctx, legal = []) {
  const pages = ctx.pdf.getPages();
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: ML, y: 55 }, end: { x: W - MR, y: 55 }, thickness: 1.2, color: C.green });
    legal.forEach((l, k) => p.drawText(cleanTextForPDF(l), { x: ML, y: 43 - k * 9, size: 7, font: ctx.f.r, color: C.gray }));
    const s = `Page ${i + 1}/${pages.length}`;
    p.drawText(s, { x: W - MR - ctx.f.r.widthOfTextAtSize(s, 7), y: 20, size: 7, font: ctx.f.r, color: C.gray });
    p.drawText(cleanTextForPDF(`(c) ${new Date().getFullYear()} NEXT LTD - Genere le ${formatDateForPDF(new Date())}`), { x: ML, y: 20, size: 7, font: ctx.f.r, color: C.gray });
  });
}
async function save(ctx, relPath) {
  const abs = path.join(MEDIA, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, await ctx.pdf.save());
  return relPath;
}

// ───────── FACTURE (1 ou plusieurs prestations) ─────────
async function generateInvoicePDF({ invoice, order, lines }) {
  const ctx = await createDoc();
  header(ctx, 'FACTURE', [`N° ${invoice.invoice_number}`, `Date : ${formatDateForPDF(invoice.issue_date)}`,
    `Echeance : ${formatDateForPDF(invoice.due_date)}`, `Commande : ${order.reference}`]);

  // Fournisseur / Client
  const colW = CW * 0.47; const rx = ML + colW + CW * 0.06; const top = ctx.y;
  [[ML, 'FOURNISSEUR'], [rx, 'CLIENT']].forEach(([x, l]) => {
    ctx.page.drawRectangle({ x, y: top - 20, width: colW, height: 20, color: C.green });
    txt(ctx, l, x + 8, top - 14, 10, 'b', C.white);
  });
  const sup = ['Numeric Export Technologies', 'RCCM : CM-DLA-02-2026-B12-00012', 'BP 15368 Douala, Cameroun',
    'Tel : (+237) 696 578 107 / 651 019 069', 'Email : team@numericexport.com'];
  sup.forEach((s, i) => txt(ctx, s, ML + 8, top - 36 - i * 13, 9, i === 0 ? 'b' : 'r', i === 0 ? C.dark : C.grayD));
  const cli = [order.company_name || 'Client', order.address, [order.city, order.country].filter(Boolean).join(', '),
    order.client_phone && `Tel : ${order.client_phone}`, order.client_email && `Email : ${order.client_email}`,
    order.tax_id && `NIF : ${order.tax_id}`].filter(Boolean);
  cli.forEach((s, i) => txt(ctx, s, rx + 8, top - 36 - i * 13, 9, i === 0 ? 'b' : 'r', i === 0 ? C.dark : C.grayD));
  ctx.y = top - 36 - Math.max(sup.length, cli.length) * 13 - 16;

  txt(ctx, `Periode : ${formatDateForPDF(order.period_start)} au ${formatDateForPDF(order.period_end)}`, ML, ctx.y, 9, 'i', C.grayD);
  ctx.y -= 20;

  section(ctx, 'DETAIL DES PRESTATIONS');
  table(ctx, [
    { label: 'DESCRIPTION', w: 0.46 }, { label: 'QUANTITE', w: 0.16, align: 'right' },
    { label: 'PRIX UNIT. HT', w: 0.18, align: 'right' }, { label: 'MONTANT HT', w: 0.20, align: 'right', bold: true },
  ], lines.map((l) => [l.label, `${qty(l.billing_basis === 'planned' ? l.quantity_planned : l.quantity_done)} ${l.unit_label}`,
    formatNumberForPDF(l.unit_price_ht), formatNumberForPDF(l.amount_ht)]), { rowH: 26 });

  // Totaux
  if (ctx.y < 190) newPage(ctx);
  const tw = 245; const tx = W - MR - tw; let ty = ctx.y - 6;
  ctx.page.drawRectangle({ x: tx, y: ty - 78, width: tw, height: 78, color: C.bg, borderWidth: 1, borderColor: C.border });
  txt(ctx, 'Sous-total HT :', tx + 12, ty - 18, 10); rtxt(ctx, `${formatNumberForPDF(invoice.subtotal)} FCFA`, W - MR - 12, ty - 18, 10, 'r', C.black);
  txt(ctx, `TVA (${Number(invoice.vat_rate)}%) :`, tx + 12, ty - 36, 10); rtxt(ctx, `${formatNumberForPDF(invoice.vat_amount)} FCFA`, W - MR - 12, ty - 36, 10, 'r', C.black);
  ctx.page.drawLine({ start: { x: tx + 12, y: ty - 46 }, end: { x: W - MR - 12, y: ty - 46 }, thickness: 1, color: C.green });
  txt(ctx, 'TOTAL TTC :', tx + 12, ty - 65, 12, 'b', C.dark); rtxt(ctx, `${formatNumberForPDF(invoice.total_amount)} FCFA`, W - MR - 12, ty - 65, 12, 'b', C.green);
  ty -= 96;
  txt(ctx, 'Arrete la presente facture a la somme de :', ML, ty, 8, 'i', C.gray);
  txt(ctx, `${convertNumberToWords(Number(invoice.total_amount))} FRANCS CFA`, ML, ty - 13, 9, 'i', C.grayD);
  ctx.y = ty - 38;

  section(ctx, 'CONDITIONS DE PAIEMENT');
  ['Delai : 30 jours apres emission de la facture', 'Mode : Virement bancaire ou espèces',
    'Banque : CCA BANK - Compte : 10039 10038 00280436301 03', `Reference a rappeler : ${invoice.invoice_number}`].forEach((s, i) => {
    ctx.page.drawRectangle({ x: ML + 2, y: ctx.y - i * 13 - 1, width: 4, height: 4, color: C.lime });
    txt(ctx, s, ML + 14, ctx.y - i * 13, 8.5);
  });
  finish(ctx, ['NEXT LTD - Numeric Export Technologies - RCCM : CM-DLA-02-2026-B12-00012',
    'Questions : team@numericexport.com | Tel : (+237) 696 578 107']);
  return save(ctx, `prestations/factures/${invoice.invoice_number}.pdf`);
}

// ───────── POINT HEBDOMADAIRE CLIENT ─────────
async function generateReportPDF({ client, start, end, summary, activities, finance }) {
  const ctx = await createDoc();
  header(ctx, "POINT D'AVANCEMENT", [`Du ${formatDateForPDF(start)} au ${formatDateForPDF(end)}`, client.company_name || '']);

  // Résumé exécutif : 3 cartes
  section(ctx, 'RESUME EXECUTIF');
  const cw = (CW - 20) / 3;
  [['Prestations en cours', summary.in_progress], ['Livrees sur la periode', summary.delivered],
    ['Total encaisse', `${formatNumberForPDF(summary.collected)} FCFA`]].forEach(([l, v], i) => {
    const x = ML + i * (cw + 10);
    ctx.page.drawRectangle({ x, y: ctx.y - 52, width: cw, height: 52, color: C.light, borderWidth: 1, borderColor: C.green });
    txt(ctx, l, x + 10, ctx.y - 16, 8.5, 'r', C.grayD);
    txt(ctx, v, x + 10, ctx.y - 39, i === 2 ? 13 : 20, 'b', C.green);
  });
  ctx.y -= 72;

  section(ctx, "TABLEAU D'ACTIVITES");
  table(ctx, [
    { label: 'REF', w: 0.14 }, { label: 'PRESTATION', w: 0.31 }, { label: 'AVANCEMENT', w: 0.27 },
    { label: 'ECHECS', w: 0.08, align: 'right' }, { label: 'STATUT / PV', w: 0.20 },
  ], activities.map((a) => {
    const prog = a.planned > 0 ? `${qty(a.done)} / ${qty(a.planned)} ${a.unit} (${Math.min(100, Math.round((a.done / a.planned) * 100))}%)` : `${qty(a.done)} ${a.unit}`;
    return [a.reference, a.label, prog, a.failed ? { t: qty(a.failed), color: C.red } : '-', `${STATUS_LABEL[a.status] || a.status} - ${a.pv}`];
  }));

  section(ctx, 'SUIVI FINANCIER DES BONS');
  table(ctx, [
    { label: 'REF', w: 0.14 }, { label: 'N° BC', w: 0.16 }, { label: 'TOTAL TTC', w: 0.20, align: 'right' },
    { label: 'REGLE', w: 0.18, align: 'right' }, { label: 'SOLDE', w: 0.18, align: 'right', bold: true }, { label: 'STATUT', w: 0.14 },
  ], finance.map((f) => [f.reference, f.bc_number, formatNumberForPDF(f.total_ttc), formatNumberForPDF(f.paid),
    { t: formatNumberForPDF(f.balance), color: f.balance > 0 ? C.red : C.green },
    { t: PAY_LABEL[f.payment_status] || f.payment_status, color: f.payment_status === 'paye' ? C.green : (f.payment_status === 'partiel' ? C.amber : C.red) }]));

  const totBal = finance.reduce((s, f) => s + f.balance, 0);
  txt(ctx, 'Solde total restant a payer :', W - MR - 230, ctx.y, 10, 'b', C.dark);
  rtxt(ctx, `${formatNumberForPDF(totBal)} FCFA`, W - MR, ctx.y, 11, 'b', totBal > 0 ? C.red : C.green);
  finish(ctx, ['Document de suivi - NEXT LTD - Numeric Export Technologies', 'Contact : team@numericexport.com | Tel : (+237) 696 578 107']);
  return save(ctx, `prestations/rapports/Point_${client.id}_${start}_${end}.pdf`);
}

module.exports = { generateInvoicePDF, generateReportPDF };
