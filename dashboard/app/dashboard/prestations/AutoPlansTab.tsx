'use client';
// dashboard/app/dashboard/prestations/AutoPlansTab.tsx
// Plans automatiques : le jour N de chaque mois, la commande du cycle écoulé est préparée toute seule.
import { useCallback, useEffect, useState } from 'react';
import Card, { CardHeader, CardTitle, CardContent } from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import { FiPlay, FiTrash2 } from 'react-icons/fi';
import { prestationsAPI as api, SERVICES, UNITS, inp, lbl } from '@/lib/prestations';

export default function AutoPlansTab({ clients, onCreated }: { clients: any[]; onCreated: () => void }) {
  const [plans, setPlans] = useState<any[]>([]);
  const [msg, setMsg] = useState('');
  const [f, setF] = useState<any>({ client_id: '', account_ids: [] as string[], title: 'Prestations mensuelles', day_of_month: 6, vat_rate: 19.25, billing_mode: 'combined', auto_issue: false });
  const [sel, setSel] = useState<Record<string, { on: boolean; price: string }>>(
    Object.fromEntries(Object.keys(SERVICES).filter((k) => k !== 'application_sur_mesure').map((k) => [k, { on: false, price: '' }])));

  const load = useCallback(() => { api.plans().then((r) => setPlans(r.plans || [])).catch(() => {}); }, []);
  useEffect(load, [load]);

  const save = async () => {
    const lines = Object.entries(sel).filter(([, v]) => v.on).map(([k, v]) => ({
      service_type: k, label: SERVICES[k], unit_label: UNITS[k], unit_price_ht: Number(v.price) || 0, tracking_mode: 'auto', billing_basis: 'done',
    }));
    if (!f.client_id || !lines.length) return setMsg('Client et au moins une prestation requis');
    try { await api.addPlan({ ...f, account_ids: f.account_ids.filter((x: string) => x !== f.client_id), lines }); setMsg('Plan enregistré'); load(); }
    catch (e: any) { setMsg(e.message); }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>Nouveau plan automatique</CardTitle></CardHeader>
        <CardContent>
          <div className="grid md:grid-cols-4 gap-3">
            <div className="md:col-span-2"><label className={lbl}>Client principal</label>
              <select className={inp} value={f.client_id} onChange={(e) => setF({ ...f, client_id: e.target.value })}>
                <option value="">Sélectionner…</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}</select></div>
            <div><label className={lbl}>Jour du mois (1-28)</label><input type="number" min={1} max={28} className={inp} value={f.day_of_month} onChange={(e) => setF({ ...f, day_of_month: Number(e.target.value) })} /></div>
            <div><label className={lbl}>TVA %</label><input type="number" className={inp} value={f.vat_rate} onChange={(e) => setF({ ...f, vat_rate: e.target.value })} /></div>
            <div className="md:col-span-2"><label className={lbl}>Intitulé</label><input className={inp} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
            <div><label className={lbl}>Facturation</label>
              <select className={inp} value={f.billing_mode} onChange={(e) => setF({ ...f, billing_mode: e.target.value })}>
                <option value="combined">Facture unique</option><option value="per_line">Une par prestation</option></select></div>
            <div><label className={lbl}>Comptes cumulés</label>
              <select multiple className={inp + ' h-20'} value={f.account_ids} onChange={(e) => setF({ ...f, account_ids: Array.from(e.target.selectedOptions).map((o) => o.value) })}>
                {clients.filter((c) => c.id !== f.client_id).map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}</select></div>
          </div>
          <div className="grid md:grid-cols-5 gap-2 mt-4">
            {Object.entries(sel).map(([k, v]) => (
              <div key={k} className={`border rounded-lg p-2 ${v.on ? 'border-primary bg-green-50' : 'border-gray-200'}`}>
                <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={v.on} onChange={() => setSel({ ...sel, [k]: { ...v, on: !v.on } })} />{SERVICES[k]}</label>
                <input type="number" placeholder="PU HT" className={inp + ' mt-2'} value={v.price} onChange={(e) => setSel({ ...sel, [k]: { ...v, price: e.target.value } })} />
              </div>))}
          </div>
          <label className="flex items-center gap-2 text-sm mt-4"><input type="checkbox" checked={f.auto_issue} onChange={(e) => setF({ ...f, auto_issue: e.target.checked })} />
            Envoi automatique : générer la/les facture(s) et les envoyer par email au client dès que la commande est préparée</label>
          <div className="flex items-center gap-3 mt-4"><Button onClick={save}>Enregistrer le plan</Button>{msg && <span className="text-sm text-gray-600">{msg}</span>}</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Plans actifs</CardTitle></CardHeader>
        <CardContent>
          <div className="divide-y divide-gray-100">
            {plans.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
                <div><b>{p.company_name}</b> · {p.title}<p className="text-xs text-gray-500">Le {p.day_of_month} de chaque mois · {(p.lines || []).map((l: any) => SERVICES[l.service_type]).join(', ')} · {p.auto_issue ? 'envoi automatique' : 'envoi manuel'}{p.last_run_period && ` · dernier cycle ${p.last_run_period}`}</p></div>
                <div className="flex items-center gap-3">
                  <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={p.active} onChange={(e) => api.togglePlan(p.id, e.target.checked).then(load)} />Actif</label>
                  <button title="Exécuter maintenant (cycle écoulé)" className="text-primary" onClick={() => api.runPlan(p.id).then(() => { setMsg('Commande préparée'); load(); onCreated(); }).catch((e) => setMsg(e.message))}><FiPlay /></button>
                  <button className="text-error" onClick={() => confirm('Supprimer ce plan ?') && api.delPlan(p.id).then(load)}><FiTrash2 /></button>
                </div>
              </div>))}
            {!plans.length && <p className="text-sm text-gray-500">Aucun plan.</p>}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
