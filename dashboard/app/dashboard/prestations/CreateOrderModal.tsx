'use client';
// dashboard/app/dashboard/prestations/CreateOrderModal.tsx
import { useState } from 'react';
import Button from '@/components/ui/Button';
import { FiX, FiPlus, FiTrash2 } from 'react-icons/fi';
import { prestationsAPI as api, SERVICES, UNITS, inp, lbl } from '@/lib/prestations';

const monthRange = () => {
  const n = new Date(); const p = (x: number) => String(x).padStart(2, '0');
  const s = new Date(n.getFullYear(), n.getMonth() - 1, 1); const e = new Date(n.getFullYear(), n.getMonth(), 0);
  const f = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return { start: f(s), end: f(e) };
};
const emptyLine = (t = 'campagne_whatsapp') => ({
  service_type: t, label: SERVICES[t], unit_label: UNITS[t], unit_price_ht: '', quantity_planned: '',
  tracking_mode: t === 'application_sur_mesure' ? 'manual' : 'auto', billing_basis: 'done',
});

export default function CreateOrderModal({ clients, onClose, onCreated }: { clients: any[]; onClose: () => void; onCreated: (id: string) => void }) {
  const r = monthRange();
  const [d, setD] = useState<any>({
    client_id: '', account_ids: [] as string[], title: '', period_start: r.start, period_end: r.end, vat_rate: 19.25,
    billing_mode: 'combined', delivery_mode: 'manual', scheduled_at: '', bc_number: '', notes: '',
  });
  const [lines, setLines] = useState<any[]>([emptyLine('distribution_factures')]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');

  const setLine = (i: number, patch: any) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const toggleAccount = (id: string) => setD({ ...d, account_ids: d.account_ids.includes(id) ? d.account_ids.filter((x: string) => x !== id) : [...d.account_ids, id] });

  const submit = async () => {
    if (!d.client_id) return setErr('Sélectionnez le client principal');
    if (!lines.length) return setErr('Ajoutez au moins une prestation');
    setBusy(true); setErr('');
    try {
      const res = await api.create({
        ...d, scheduled_at: d.delivery_mode === 'auto' && d.scheduled_at ? new Date(d.scheduled_at).toISOString() : null,
        account_ids: d.account_ids.filter((x: string) => x !== d.client_id),
        lines: lines.map((l) => ({ ...l, unit_price_ht: Number(l.unit_price_ht) || 0, quantity_planned: Number(l.quantity_planned) || 0 })),
      });
      onCreated(res.order.id);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl w-full max-w-3xl max-h-[92vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-5 border-b border-gray-200">
          <h2 className="text-lg font-bold text-dark">Nouvelle commande de prestations</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-dark"><FiX size={20} /></button>
        </div>
        <div className="p-5 space-y-5">
          {err && <div className="bg-red-50 text-red-700 text-sm rounded-lg p-3">{err}</div>}

          <div className="grid md:grid-cols-2 gap-3">
            <div><label className={lbl}>Client principal *</label>
              <select className={inp} value={d.client_id} onChange={(e) => setD({ ...d, client_id: e.target.value })}>
                <option value="">Sélectionner…</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}</select></div>
            <div><label className={lbl}>Intitulé</label><input className={inp} placeholder="Ex : Prestations septembre 2026" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} /></div>
            <div><label className={lbl}>Période du</label><input type="date" className={inp} value={d.period_start} onChange={(e) => setD({ ...d, period_start: e.target.value })} /></div>
            <div><label className={lbl}>au</label><input type="date" className={inp} value={d.period_end} onChange={(e) => setD({ ...d, period_end: e.target.value })} /></div>
            <div><label className={lbl}>TVA %</label><input type="number" step="0.01" className={inp} value={d.vat_rate} onChange={(e) => setD({ ...d, vat_rate: e.target.value })} /></div>
            <div><label className={lbl}>N° Bon de commande (optionnel)</label><input className={inp} value={d.bc_number} onChange={(e) => setD({ ...d, bc_number: e.target.value })} /></div>
          </div>

          <div>
            <label className={lbl}>Comptes additionnels à cumuler (multi-comptes)</label>
            <input className={inp + ' mb-2'} placeholder="Filtrer les comptes…" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="max-h-28 overflow-y-auto border border-gray-200 rounded-lg p-2 grid grid-cols-2 gap-1">
              {clients.filter((c) => c.id !== d.client_id && (c.company_name || '').toLowerCase().includes(q.toLowerCase())).map((c) => (
                <label key={c.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.account_ids.includes(c.id)} onChange={() => toggleAccount(c.id)} />{c.company_name}</label>))}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2"><h3 className="font-semibold text-dark">Prestations</h3>
              <Button size="sm" variant="outline" onClick={() => setLines([...lines, emptyLine()])}><FiPlus className="mr-1" />Ajouter</Button></div>
            <div className="space-y-2">
              {lines.map((l, i) => (
                <div key={i} className="grid grid-cols-2 md:grid-cols-12 gap-2 items-end bg-gray-50 rounded-lg p-2">
                  <div className="md:col-span-3"><label className={lbl}>Type</label>
                    <select className={inp} value={l.service_type} onChange={(e) => setLine(i, emptyLine(e.target.value))}>
                      {Object.entries(SERVICES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
                  <div className="md:col-span-3"><label className={lbl}>Libellé</label><input className={inp} value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} /></div>
                  <div className="md:col-span-2"><label className={lbl}>PU HT</label><input type="number" className={inp} value={l.unit_price_ht} onChange={(e) => setLine(i, { unit_price_ht: e.target.value })} /></div>
                  <div className="md:col-span-2"><label className={lbl}>Qté prévue</label><input type="number" className={inp} value={l.quantity_planned} onChange={(e) => setLine(i, { quantity_planned: e.target.value })} /></div>
                  <div className="md:col-span-1"><label className={lbl}>Suivi</label>
                    <select className={inp} value={l.tracking_mode} onChange={(e) => setLine(i, { tracking_mode: e.target.value })}><option value="auto">Auto</option><option value="manual">Manuel</option></select></div>
                  <button className="text-error pb-2" onClick={() => setLines(lines.filter((_, k) => k !== i))}><FiTrash2 /></button>
                </div>
              ))}
            </div>
            <p className="text-xs text-gray-500 mt-1">Les prestations en suivi « Auto » sont calculées depuis les tables campagnes, factures, chatbot, clics de paiement et contacts sur la période choisie.</p>
          </div>

          <div className="grid md:grid-cols-3 gap-3">
            <div><label className={lbl}>Facturation</label>
              <select className={inp} value={d.billing_mode} onChange={(e) => setD({ ...d, billing_mode: e.target.value })}>
                <option value="combined">Facture unique (toutes prestations)</option><option value="per_line">Une facture par prestation</option></select></div>
            <div><label className={lbl}>Envoi</label>
              <select className={inp} value={d.delivery_mode} onChange={(e) => setD({ ...d, delivery_mode: e.target.value })}>
                <option value="manual">Manuel</option><option value="auto">Automatique programmé</option></select></div>
            {d.delivery_mode === 'auto' && <div><label className={lbl}>Date/heure d'envoi</label><input type="datetime-local" className={inp} value={d.scheduled_at} onChange={(e) => setD({ ...d, scheduled_at: e.target.value })} /></div>}
          </div>
        </div>
        <div className="flex justify-end gap-2 p-5 border-t border-gray-200">
          <Button variant="outline" onClick={onClose}>Annuler</Button>
          <Button isLoading={busy} onClick={submit}>Créer la commande</Button>
        </div>
      </div>
    </div>
  );
}
