// dashboard/lib/prestations.ts — client API + constantes du module Prestations
// ⚠️ getToken() : adaptez à la façon dont votre dashboard stocke le JWT (ou réutilisez votre instance axios de '@/lib/api').

// NEXT_PUBLIC_API_URL contient déjà /api/v1 (cf. Sidebar.tsx) ; le token est lu dans localStorage('token')
const API_BASE = (process.env.NEXT_PUBLIC_API_URL || 'https://api.numericexport.com/api/v1').replace(/\/$/, '');
export const API_ROOT = API_BASE.replace(/\/api\/v1$/, '');
const API = `${API_BASE}/prestations`;

const getToken = () =>
  typeof window === 'undefined' ? '' : localStorage.getItem('token') || '';

async function http(path: string, init: RequestInit = {}, asBlob = false): Promise<any> {
  const isForm = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${getToken()}`, ...(init.body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e.message || `Erreur ${res.status}`);
  }
  return asBlob ? res.blob() : res.json();
}
const qs = (o: Record<string, any> = {}) => {
  const p = new URLSearchParams();
  Object.entries(o).forEach(([k, v]) => v !== undefined && v !== null && v !== '' && p.set(k, String(v)));
  const s = p.toString();
  return s ? `?${s}` : '';
};
const body = (b: any) => JSON.stringify(b ?? {});

export const prestationsAPI = {
  clients: () => http('/clients'),
  list: (f: any) => http(`/${qs(f)}`),
  get: (id: string) => http(`/${id}`),
  create: (d: any) => http('/', { method: 'POST', body: body(d) }),
  update: (id: string, d: any) => http(`/${id}`, { method: 'PATCH', body: body(d) }),
  sync: (id: string) => http(`/${id}/sync`, { method: 'POST' }),
  setStatus: (id: string, d: any) => http(`/${id}/status`, { method: 'POST', body: body(d) }),
  addLine: (id: string, d: any) => http(`/${id}/lines`, { method: 'POST', body: body(d) }),
  updateLine: (lineId: string, d: any) => http(`/lines/${lineId}`, { method: 'PATCH', body: body(d) }),
  removeLine: (lineId: string) => http(`/lines/${lineId}`, { method: 'DELETE' }),
  addPayment: (id: string, d: any) => http(`/${id}/payments`, { method: 'POST', body: body(d) }),
  invoices: (id: string, d: any) => http(`/${id}/invoices`, { method: 'POST', body: body(d) }),
  sendInvoice: (invoiceId: string) => http(`/invoices/${invoiceId}/send`, { method: 'POST' }),
  upload: (id: string, docType: string, file: File) => {
    const fd = new FormData(); fd.append('doc_type', docType); fd.append('file', file);
    return http(`/${id}/documents`, { method: 'POST', body: fd });
  },
  analytics: (f: any) => http(`/analytics${qs(f)}`),
  exportCSV: (f: any) => http(`/export${qs(f)}`, {}, true),
  reports: (clientId?: string) => http(`/reports${qs({ client_id: clientId })}`),
  genReport: (d: any) => http('/reports/generate', { method: 'POST', body: body(d) }),
  previewReport: (id: string) => http(`/reports/${id}/preview`, {}, true),
  sendReport: (id: string, d: any) => http(`/reports/${id}/send`, { method: 'POST', body: body(d) }),
  schedules: () => http('/report-schedules'),
  addSchedule: (d: any) => http('/report-schedules', { method: 'POST', body: body(d) }),
  delSchedule: (id: string) => http(`/report-schedules/${id}`, { method: 'DELETE' }),
  plans: () => http('/auto-plans'),
  addPlan: (d: any) => http('/auto-plans', { method: 'POST', body: body(d) }),
  runPlan: (id: string) => http(`/auto-plans/${id}/run`, { method: 'POST' }),
  togglePlan: (id: string, active: boolean) => http(`/auto-plans/${id}`, { method: 'PATCH', body: body({ active }) }),
  delPlan: (id: string) => http(`/auto-plans/${id}`, { method: 'DELETE' }),
};

// ───────── Constantes ─────────
export const STATUSES = [
  { key: 'commande', label: 'Commande établie' },
  { key: 'bc_sorti', label: 'BC sorti' },
  { key: 'en_cours', label: 'En cours' },
  { key: 'pv_sorti', label: 'PV sorti / Livré' },
  { key: 'paye', label: 'Payé' },
];
export const SERVICES: Record<string, string> = {
  campagne_whatsapp: 'Campagnes WhatsApp',
  chatbot_whatsapp: 'Chatbot WhatsApp',
  distribution_factures: 'Distribution factures WhatsApp',
  paiement_whatsapp: 'Paiements WhatsApp',
  application_sur_mesure: 'Application sur mesure',
  collecte_contacts: 'Collecte de contacts',
};
export const UNITS: Record<string, string> = {
  campagne_whatsapp: 'message', chatbot_whatsapp: 'conversation', distribution_factures: 'facture',
  paiement_whatsapp: 'transaction', application_sur_mesure: 'jour-homme', collecte_contacts: 'contact',
};
export const PAY_BADGE: Record<string, { label: string; cls: string }> = {
  non_paye: { label: 'Non payé', cls: 'bg-red-100 text-red-700' },
  partiel: { label: 'Partiel', cls: 'bg-amber-100 text-amber-700' },
  paye: { label: 'Payé', cls: 'bg-green-100 text-green-700' },
};
export const STATUS_CLS: Record<string, string> = {
  commande: 'bg-gray-100 text-gray-700', bc_sorti: 'bg-blue-100 text-blue-700', en_cours: 'bg-amber-100 text-amber-700',
  pv_sorti: 'bg-emerald-100 text-emerald-700', paye: 'bg-green-600 text-white',
};

export const fmtMoney = (n: any) => `${new Intl.NumberFormat('fr-FR').format(Math.round(Number(n) || 0))} FCFA`;
export const fmtNum = (n: any) => new Intl.NumberFormat('fr-FR').format(Math.round(Number(n) || 0));
export const fmtDate = (s?: string | null) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '-');
export const mediaUrl = (p: string) => `${API_ROOT}/media/${p}`;

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const today = () => ymd(new Date());
export const daysAgo = (n: number) => ymd(new Date(Date.now() - n * 86400000));

export function periodRange(preset: string, cs = '', ce = '') {
  const n = new Date();
  if (preset === 'week') {
    const dow = (n.getDay() + 6) % 7;
    const s = new Date(n.getFullYear(), n.getMonth(), n.getDate() - dow);
    return { start: ymd(s), end: ymd(new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6)) };
  }
  if (preset === 'month') return { start: ymd(new Date(n.getFullYear(), n.getMonth(), 1)), end: ymd(new Date(n.getFullYear(), n.getMonth() + 1, 0)) };
  if (preset === 'year') return { start: `${n.getFullYear()}-01-01`, end: `${n.getFullYear()}-12-31` };
  if (preset === 'custom') return { start: cs, end: ce };
  return { start: '', end: '' }; // all
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

// classes utilitaires (charte vert / blanc : classe Tailwind `primary` déjà utilisée dans le dashboard)
export const inp = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary bg-white';
export const lbl = 'block text-xs font-medium text-gray-600 mb-1';
