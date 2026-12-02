'use strict';
/**
 * Emails du module prestations — compatibles Outlook bureau (moteur de rendu Word).
 * Règles appliquées : mise en page 100 % tableaux, styles inline, bgcolor en attribut,
 * aucun flex/grid/gradient/border-radius, barres de progression en cellules, bouton VML pour Outlook,
 * polices Arial, largeur fixe 640 px, texte alternatif (multipart) fourni.
 * Emplacement : api/src/services/prestations.email.js
 */
const B = { green: '#1a5d1a', dark: '#0f410f', light: '#e0f2e9', bg: '#eef3ee', border: '#dfe7df',
  text: '#333333', muted: '#6b7280', red: '#b42318', amber: '#b54708', blue: '#1d4ed8', teal: '#0f766e' };
const F = 'font-family:Arial,Helvetica,sans-serif;';
const LOGO = process.env.EMAIL_LOGO_URL || 'https://api.numericexport.com/api/logo.png';

const SERVICE = {
  campagne_whatsapp: 'Campagnes WhatsApp', chatbot_whatsapp: 'Chatbot WhatsApp', distribution_factures: 'Distribution de factures WhatsApp',
  paiement_whatsapp: 'Paiements WhatsApp', application_sur_mesure: 'Application sur mesure', collecte_contacts: 'Collecte de contacts',
};
const STATUS = { commande: ['Commande établie', B.muted], bc_sorti: ['BC sorti', B.blue], en_cours: ['En cours', B.amber],
  pv_sorti: ['PV sorti / Livré', B.teal], paye: ['Payé', B.green] };
const PAY = { non_paye: ['Non payé', B.red], partiel: ['Partiel', B.amber], paye: ['Payé', B.green] };

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v) => Number(v) || 0;
const nf = (n) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(num(n)).replace(/[\u00A0\u202F]/g, ' ');
const mp = (n) => `${nf(n)} FCFA`;                                   // texte brut
const money = (n) => `${nf(n).replace(/ /g, '&nbsp;')}&nbsp;FCFA`;   // HTML (insécable)
const fd = (s) => (s ? `${String(s).slice(8, 10)}/${String(s).slice(5, 7)}/${String(s).slice(0, 4)}` : '-');
const dot = (c) => `<span style="color:${c};font-size:12px;">&#9679;</span>&nbsp;`;

// ───────── Briques HTML ─────────
function bar(p) {
  const v = Math.max(0, Math.min(100, Math.round(p)));
  const cell = (w, c) => `<td width="${w}%" height="6" bgcolor="${c}" style="font-size:1px;line-height:6px;mso-line-height-rule:exactly;">&nbsp;</td>`;
  const cells = v <= 0 ? cell(100, '#dfe7df') : v >= 100 ? cell(100, B.green) : cell(v, B.green) + cell(100 - v, '#dfe7df');
  return `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>${cells}</tr></table>`;
}
function kpis(items) {
  const w = Math.floor(100 / items.length);
  return `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="6"><tr>${items.map((k) =>
    `<td width="${w}%" valign="top" bgcolor="${B.light}" style="${F}padding:12px 10px;border-left:4px solid ${B.green};">
      <div style="${F}font-size:10px;color:${B.muted};text-transform:uppercase;">${esc(k.label)}</div>
      <div style="${F}font-size:${k.small ? 14 : 22}px;font-weight:bold;color:${k.color || B.green};padding-top:6px;">${k.value}</div></td>`).join('')}</tr></table>`;
}
const section = (t) => `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td style="${F}padding:22px 0 8px 0;font-size:14px;font-weight:bold;color:${B.dark};border-bottom:2px solid ${B.green};">${esc(t)}</td></tr><tr><td height="10" style="font-size:1px;line-height:10px;">&nbsp;</td></tr></table>`;
function table(cols, rows) {
  const head = cols.map((c) => `<td width="${c.w}" align="${c.align || 'left'}" bgcolor="${B.green}" style="${F}font-size:11px;font-weight:bold;color:#ffffff;padding:8px;">${esc(c.label)}</td>`).join('');
  const body = rows.length
    ? rows.map((r, i) => `<tr>${r.map((cell, k) => `<td valign="top" align="${cols[k].align || 'left'}" bgcolor="${i % 2 ? '#ffffff' : '#f7faf7'}" style="${F}font-size:12px;line-height:17px;color:${B.text};padding:8px;border-bottom:1px solid ${B.border};">${cell}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${cols.length}" style="${F}font-size:12px;color:${B.muted};padding:12px 8px;">Aucune donnée sur la période.</td></tr>`;
  return `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>${head}</tr>${body}</table>`;
}
function notes(items) {
  const col = { good: B.green, warn: B.amber, info: B.blue };
  return `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${items.map((n) =>
    `<tr><td width="4" bgcolor="${col[n.tone] || B.blue}" style="font-size:1px;">&nbsp;</td><td bgcolor="#f7faf7" style="${F}font-size:12px;line-height:18px;color:${B.text};padding:9px 12px;">${esc(n.text)}</td></tr><tr><td colspan="2" height="6" style="font-size:1px;line-height:6px;">&nbsp;</td></tr>`).join('')}</table>`;
}
function button(href, label) {
  return `<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${esc(href)}" style="height:40px;v-text-anchor:middle;width:240px;" arcsize="8%" stroke="f" fillcolor="${B.green}"><w:anchorlock/><center style="color:#ffffff;font-family:Arial,sans-serif;font-size:14px;font-weight:bold;">${esc(label)}</center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a href="${esc(href)}" style="background-color:${B.green};color:#ffffff;display:inline-block;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;line-height:40px;text-align:center;text-decoration:none;width:240px;">${esc(label)}</a><!--<![endif]-->`;
}
const p = (html) => `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td style="${F}font-size:13px;line-height:20px;color:${B.text};padding:4px 0 8px 0;">${html}</td></tr></table>`;

function layout({ title, preheader = '', headerTitle, headerSub = '', body }) {
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="fr">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="x-apple-disable-message-reformatting" />
<!--[if mso]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<title>${esc(title)}</title>
<style type="text/css">
body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}
table,td{mso-table-lspace:0pt;mso-table-rspace:0pt;}
img{-ms-interpolation-mode:bicubic;border:0;outline:none;text-decoration:none;}
body{margin:0!important;padding:0!important;width:100%!important;}
@media only screen and (max-width:640px){.wrap{width:100%!important;}}
</style>
</head>
<body style="margin:0;padding:0;background-color:${B.bg};" bgcolor="${B.bg}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${B.bg};">${esc(preheader)}</div>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${B.bg}"><tr><td align="center" style="padding:20px 8px;">
<!--[if mso]><table role="presentation" width="640" align="center" border="0" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table role="presentation" class="wrap" width="640" border="0" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="width:640px;max-width:640px;border:1px solid ${B.border};">
  <tr><td bgcolor="${B.green}" style="padding:18px 28px;">
    <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr>
      <td valign="middle"><img src="${esc(LOGO)}" width="110" alt="NEXT LTD" style="display:block;border:0;${F}font-size:18px;font-weight:bold;color:#ffffff;" /></td>
      <td valign="middle" align="right" style="${F}font-size:12px;color:#d7ecd7;">Suivi des prestations</td>
    </tr></table></td></tr>
  <tr><td bgcolor="${B.dark}" style="padding:16px 28px;">
    <div style="${F}font-size:20px;font-weight:bold;color:#ffffff;">${esc(headerTitle)}</div>
    ${headerSub ? `<div style="${F}font-size:12px;color:#d7ecd7;padding-top:4px;">${esc(headerSub)}</div>` : ''}</td></tr>
  <tr><td style="padding:22px 28px 26px 28px;">${body}</td></tr>
  <tr><td bgcolor="${B.dark}" align="center" style="${F}font-size:11px;line-height:17px;color:#d7ecd7;padding:16px 28px;">
    NEXT LTD &ndash; Numeric Export Technologies &nbsp;|&nbsp; Douala, Cameroun<br />
    <a href="mailto:team@numericexport.com" style="color:#ffffff;text-decoration:underline;">team@numericexport.com</a> &nbsp;|&nbsp; (+237) 696 578 107 / 651 019 069<br />
    <span style="color:#a9c9a9;">Message automatique &ndash; merci de ne pas modifier l'objet en cas de réponse.</span></td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;
}

// ───────── Commentaires pertinents (générés à partir des chiffres) ─────────
function insights({ activities = [], finance = [], summary = {} }) {
  const out = []; const add = (tone, text) => { if (!out.some((o) => o.text === text)) out.push({ tone, text }); };
  for (const a of activities) {
    const m = a.metrics || {}; const done = num(a.done); const plan = num(a.planned); const failed = num(a.failed);
    const pc = plan > 0 ? Math.round((done / plan) * 100) : null;
    switch (a.service_type) {
      case 'campagne_whatsapp': {
        if (!m.campaigns && !done) break;
        const dr = num(m.delivery_rate);
        add(dr >= 95 ? 'good' : dr < 85 ? 'warn' : 'info',
          `Campagnes WhatsApp : ${nf(m.campaigns)} campagne(s), ${nf(done)} message(s) envoyé(s)${pc !== null ? ` (${pc}% du volume prévu)` : ''}. Taux de livraison ${dr}% et taux de lecture ${num(m.read_rate)}%${dr >= 95 ? ' : la délivrabilité est excellente' : dr < 85 ? ' : un nettoyage de la base de numéros est recommandé pour améliorer la délivrabilité' : ''}.`);
        break;
      }
      case 'distribution_factures': {
        const fr = done + failed > 0 ? Math.round((failed / (done + failed)) * 1000) / 10 : 0;
        add(fr > 5 ? 'warn' : 'good',
          `Distribution des factures : ${nf(done)} facture(s) distribuée(s) sur WhatsApp${plan ? ` sur ${nf(plan)} à traiter (${pc}%)` : ''}, livraison ${num(m.delivery_rate)}% et lecture ${num(m.read_rate)}%. ${failed ? `${nf(failed)} échec(s) (${fr}%)${fr > 5 ? ' : une vérification des numéros concernés est conseillée.' : ', niveau normal.'}` : 'Aucun échec constaté.'}`);
        break;
      }
      case 'paiement_whatsapp': {
        const top = Object.entries(m.by_method || {}).sort((x, y) => y[1] - x[1])[0];
        add('info', `Paiements WhatsApp : ${nf(done)} clic(s) sur les liens de paiement pour ${nf(m.contracts)} contrat(s) distinct(s)${top ? `. Moyen le plus utilisé : ${top[0]} (${nf(top[1])} clic(s))` : ''}.`);
        break;
      }
      case 'collecte_contacts':
        add('info', `Collecte de contacts : ${nf(done)} numéro(s) WhatsApp collecté(s) et validé(s), dont ${nf(m.activated)} activé(s).`);
        break;
      case 'chatbot_whatsapp':
        add('info', `Chatbot : ${nf(done)} conversation(s) active(s) sur la période, dont ${nf(m.new_conv)} nouvelle(s) et ${nf(m.closed)} clôturée(s).`);
        break;
      case 'application_sur_mesure':
        if (pc !== null) add(pc >= 100 ? 'good' : 'info', `Application sur mesure : ${pc}% du périmètre réalisé (${nf(done)} / ${nf(plan)} ${a.unit}).`);
        break;
      default: break;
    }
  }
  const due = finance.filter((f) => num(f.balance) > 0);
  const balance = due.reduce((t, f) => t + num(f.balance), 0);
  const pvDue = due.filter((f) => f.status === 'pv_sorti');
  if (due.length) {
    add(pvDue.length ? 'warn' : 'info', `Reste à régler : ${mp(balance)} sur ${due.length} bon(s)${pvDue.length ? ` ; le PV a déjà été émis pour ${pvDue.map((f) => f.reference).join(', ')}, nous vous remercions de bien vouloir procéder au règlement` : ''}.`);
  } else if (finance.length) add('good', 'Tous les bons sont soldés. Merci pour votre règlement.');
  if (num(summary.collected) > 0) add('good', `${mp(summary.collected)} encaissé(s) sur la période : merci pour votre confiance.`);
  if (!activities.length) add('info', 'Aucune prestation active sur la période.');
  return out.slice(0, 9);
}

// ───────── Point hebdomadaire client ─────────
function buildReportEmail({ client, start, end, summary, link }) {
  const s = summary || {}; const acts = s.activities || []; const fin = s.finance || [];
  const balance = fin.reduce((t, f) => t + Math.max(0, num(f.balance)), 0);
  const comments = insights({ activities: acts, finance: fin, summary: s });
  const subject = `Point d'avancement ${client.company_name || ''} – du ${fd(start)} au ${fd(end)}`.replace(/\s+/g, ' ');

  const actRows = acts.map((a) => {
    const m = a.metrics || {}; const plan = num(a.planned); const pc = plan > 0 ? Math.round((num(a.done) / plan) * 100) : null;
    const prog = pc !== null ? `${nf(a.done)} / ${nf(plan)} ${esc(a.unit)}<br />${bar(pc)}<span style="font-size:11px;color:${B.muted};">${Math.min(pc, 999)}%</span>` : `${nf(a.done)} ${esc(a.unit)}`;
    const ind = [];
    if (m.delivery_rate !== undefined) ind.push(`Livraison ${num(m.delivery_rate)}%`, `Lecture ${num(m.read_rate)}%`);
    if (num(a.failed)) ind.push(`<span style="color:${B.red};">Échecs ${nf(a.failed)}</span>`);
    if (m.contracts !== undefined) ind.push(`${nf(m.contracts)} contrat(s)`);
    if (m.activated !== undefined) ind.push(`${nf(m.activated)} activé(s)`);
    if (m.new_conv !== undefined) ind.push(`${nf(m.new_conv)} nouvelle(s)`);
    const [sl, sc] = STATUS[a.status] || [a.status, B.muted];
    return [`<b>${esc(a.reference)}</b>`, `${esc(a.label)}<br /><span style="font-size:11px;color:${B.muted};">${esc(SERVICE[a.service_type] || '')}</span>`,
      prog, ind.length ? ind.join('<br />') : '&ndash;', `${dot(sc)}${esc(sl)}<br /><span style="font-size:11px;color:${B.muted};">${esc(a.pv)}</span>`];
  });
  const finRows = fin.map((f) => {
    const [pl, pcol] = PAY[f.payment_status] || [f.payment_status, B.muted];
    return [`<b>${esc(f.reference)}</b>`, esc(f.bc_number), money(f.total_ttc), money(f.paid),
      `<b style="color:${num(f.balance) > 0 ? B.red : B.green};">${money(f.balance)}</b>`, `${dot(pcol)}${esc(pl)}`];
  });

  const body = [
    p(`Bonjour,`),
    p(`Veuillez trouver ci-dessous votre point d'avancement pour la période du <b>${fd(start)}</b> au <b>${fd(end)}</b>. Le rapport détaillé est joint à ce message au format PDF.`),
    section('Résumé exécutif'),
    kpis([{ label: 'Prestations en cours', value: nf(s.in_progress) }, { label: 'Livrées sur la période', value: nf(s.delivered) },
      { label: 'Total encaissé', value: money(s.collected), small: true },
      { label: 'Solde à régler', value: money(balance), small: true, color: balance > 0 ? B.red : B.green }]),
    section('Commentaires sur l\'activité'),
    notes(comments),
    section('Activités par prestation'),
    table([{ label: 'Réf.', w: '12%' }, { label: 'Prestation', w: '24%' }, { label: 'Avancement', w: '24%' }, { label: 'Indicateurs', w: '18%' }, { label: 'Statut / PV', w: '22%' }], actRows),
    section('Suivi financier des bons'),
    table([{ label: 'Réf.', w: '14%' }, { label: 'N° BC', w: '16%' }, { label: 'Total TTC', w: '20%', align: 'right' },
      { label: 'Réglé', w: '18%', align: 'right' }, { label: 'Solde', w: '18%', align: 'right' }, { label: 'Statut', w: '14%' }], finRows),
    `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:26px 0 6px 0;">${button(link, 'Consulter le rapport en ligne')}</td></tr></table>`,
    p(`Pour toute question sur ces éléments, notre équipe reste à votre disposition.<br />Cordialement,<br /><b>L'équipe NEXT LTD</b>`),
  ].join('');

  const html = layout({ title: subject, preheader: `${nf(s.in_progress)} prestation(s) en cours · ${mp(s.collected)} encaissé(s) · solde ${mp(balance)}`,
    headerTitle: 'Point d\'avancement des prestations', headerSub: `${client.company_name || ''} · du ${fd(start)} au ${fd(end)}`, body });

  const text = [`Point d'avancement ${client.company_name || ''} – du ${fd(start)} au ${fd(end)}`, '',
    `En cours : ${nf(s.in_progress)} | Livrées : ${nf(s.delivered)} | Encaissé : ${mp(s.collected)} | Solde : ${mp(balance)}`, '', 'COMMENTAIRES',
    ...comments.map((c) => `- ${c.text}`), '', 'ACTIVITÉS',
    ...acts.map((a) => `- ${a.reference} ${a.label} : ${nf(a.done)}${num(a.planned) ? ` / ${nf(a.planned)}` : ''} ${a.unit} (${(STATUS[a.status] || [a.status])[0]}, ${a.pv})`), '', 'FINANCES',
    ...fin.map((f) => `- ${f.reference} (BC ${f.bc_number}) : total ${mp(f.total_ttc)}, réglé ${mp(f.paid)}, solde ${mp(f.balance)}`), '',
    `Rapport en ligne : ${link}`, '', 'Cordialement,', 'L\'équipe NEXT LTD'].join('\n');
  return { subject, html, text };
}

// ───────── Facture ─────────
function buildInvoiceEmail({ invoice: i, lines }) {
  const subject = `Facture ${i.invoice_number} – ${i.reference} – NEXT LTD`;
  const rows = lines.map((l) => [esc(l.description), `${nf(l.quantity)}`, money(l.unit_price), `<b>${money(l.amount_ht)}</b>`]);
  const body = [
    p(`Bonjour ${esc(i.company_name || '')},`),
    p(`Veuillez trouver ci-joint la facture <b>${esc(i.invoice_number)}</b> relative à la commande <b>${esc(i.reference)}</b> (période du ${fd(i.ps)} au ${fd(i.pe)}).`),
    kpis([{ label: 'Montant HT', value: money(i.subtotal), small: true }, { label: `TVA ${num(i.vat_rate)}%`, value: money(i.vat_amount), small: true },
      { label: 'Total TTC', value: money(i.total_amount), small: true }, { label: 'Échéance', value: fd(i.due_date), small: true }]),
    section('Détail des prestations'),
    table([{ label: 'Prestation', w: '46%' }, { label: 'Quantité', w: '14%', align: 'right' }, { label: 'PU HT', w: '18%', align: 'right' }, { label: 'Montant HT', w: '22%', align: 'right' }], rows),
    section('Modalités de règlement'),
    p(`Délai : 30 jours après émission &ndash; Mode : virement bancaire ou espèces.<br />Banque : CCA BANK &ndash; Compte : 10039 10038 00280436301 03<br />Merci de rappeler la référence <b>${esc(i.invoice_number)}</b> lors du règlement.`),
    p(`Cordialement,<br /><b>L'équipe NEXT LTD</b>`),
  ].join('');
  const html = layout({ title: subject, preheader: `Facture ${i.invoice_number} · ${mp(i.total_amount)} · échéance ${fd(i.due_date)}`, headerTitle: `Facture ${i.invoice_number}`, headerSub: `Commande ${i.reference}`, body });
  const text = `Facture ${i.invoice_number} (${i.reference})\nTotal TTC : ${mp(i.total_amount)}\nÉchéance : ${fd(i.due_date)}\n\n${lines.map((l) => `- ${l.description} : ${mp(l.amount_ht)}`).join('\n')}\n\nCordialement,\nL'équipe NEXT LTD`;
  return { subject, html, text };
}

// ───────── Notification interne équipe ─────────
function buildNoticeEmail({ title, intro = '', rows = [] }) {
  const body = [intro && p(esc(intro)),
    `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows.map(([k, v], n) =>
      `<tr><td width="34%" bgcolor="${B.light}" style="${F}font-size:12px;font-weight:bold;color:${B.dark};padding:8px 10px;border-bottom:1px solid #ffffff;">${esc(k)}</td><td bgcolor="${n % 2 ? '#ffffff' : '#f7faf7'}" style="${F}font-size:12px;color:${B.text};padding:8px 10px;border-bottom:1px solid ${B.border};">${esc(v)}</td></tr>`).join('')}</table>`].join('');
  return layout({ title, headerTitle: title, body });
}

module.exports = { buildReportEmail, buildInvoiceEmail, buildNoticeEmail, insights };
