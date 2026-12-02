'use client';
// dashboard/app/dashboard/prestations/OrderModal.tsx
import { useCallback, useEffect, useState } from 'react';
import Button from '@/components/ui/Button';
import { FiX, FiRefreshCw, FiTrash2, FiFileText, FiMail, FiUpload } from 'react-icons/fi';
import {
  prestationsAPI as api, STATUSES, SERVICES, UNITS, PAY_BADGE, STATUS_CLS, fmtMoney, fmtNum, fmtDate, mediaUrl, today, inp, lbl,
} from '@/lib/prestations';

export default function OrderModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [o, setO] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [adv, setAdv] = useState({ num: '', date: today(), note: '' });
  const [pay, setPay] = useState({ amount: '', method: 'virement', reference: '', paid_at: today(), invoice_id: '' });
  const [nl, setNl] = useState<any>({ service_type: 'campagne_whatsapp', label: '', unit_price_ht: '', quantity_planned: '', tracking_mode: 'auto', billing_basis: 'done' });

  const load = useCallback(async () => { const r = await api.get(id); setO(r.order); }, [id]);
  useEffect(() => { load().catch((e) => setErr(e.message)); }, [load]);

  const run = async (fn: () => Promise<any>, after?: () => void) => {
    setBusy(true); setErr('');
    try { const r = await fn(); if (r?.order) setO(r.order); else await load(); onChanged(); after?.(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  if (!o) return <Shell onClose={onClose}><p className="p-10 text-center text-gray-500">{err || 'Chargement…'}</p></Shell>;

  const idx = STATUSES.findIndex((s) => s.key === o.status);
  const next = STATUSES[idx + 1];
  const balance = Number(o.total_ttc) - Number(o.amount_paid);
  const pb = PAY_BADGE[o.payment_status];

  return (
    <Shell onClose={onClose}>
      <div className="p-5 border-b border-gray-200 flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2"><h2 className="text-xl font-bold text-primary">{o.reference}</h2>
            <span className={`px-2 py-1 rounded-full text-xs ${STATUS_CLS[o.status]}`}>{STATUSES[idx].label}</span>
            <span className={`px-2 py-1 rounded-full text-xs ${pb.cls}`}>{pb.label}</span></div>
          <p className="text-dark font-medium mt-1">{o.company_name}{o.accounts?.length > 1 && <span className="text-gray-500 font-normal"> + {o.accounts.length - 1} compte(s) cumulé(s)</span>}</p>
          <p className="text-sm text-gray-500">{o.title} · {fmtDate(o.period_start)} → {fmtDate(o.period_end)}</p>
        </div>
        <div className="text-right">
          <p className="text-xs text-gray-500">Total TTC</p><p className="text-xl font-bold">{fmtMoney(o.total_ttc)}</p>
          <p className="text-xs text-gray-500">Solde : <b className={balance > 0 ? 'text-error' : 'text-green-600'}>{fmtMoney(balance)}</b></p>
        </div>
      </div>

      <div className="p-5 space-y-6">
        {err && <div className="bg-red-50 text-red-700 text-sm rounded-lg p-3">{err}</div>}

        {/* Workflow */}
        <section>
          <div className="flex items-center gap-1">
            {STATUSES.map((s, i) => (
              <div key={s.key} className="flex-1">
                <div className={`h-2 rounded ${i <= idx ? 'bg-primary' : 'bg-gray-200'}`} />
                <p className={`text-[11px] mt-1 ${i === idx ? 'font-semibold text-primary' : 'text-gray-500'}`}>{s.label}</p>
              </div>
            ))}
          </div>
          <div className="text-xs text-gray-500 mt-2 flex gap-4 flex-wrap">
            <span>BC : <b>{o.bc_number || '-'}</b> ({fmtDate(o.bc_date)})</span><span>PV : <b>{o.pv_number || '-'}</b> ({fmtDate(o.pv_date)})</span>
          </div>
          {next && (
            <div className="mt-3 flex flex-wrap items-end gap-2 bg-green-50 rounded-lg p-3">
              {(next.key === 'bc_sorti' || next.key === 'pv_sorti') && (<>
                <div><label className={lbl}>{next.key === 'bc_sorti' ? 'N° Bon de commande' : 'N° Procès-verbal'}</label>
                  <input className={inp} value={adv.num} onChange={(e) => setAdv({ ...adv, num: e.target.value })} /></div>
                <div><label className={lbl}>Date</label><input type="date" className={inp} value={adv.date} onChange={(e) => setAdv({ ...adv, date: e.target.value })} /></div>
              </>)}
              <Button isLoading={busy} onClick={() => run(() => api.setStatus(id, {
                status: next.key, note: adv.note,
                ...(next.key === 'bc_sorti' ? { bc_number: adv.num, bc_date: adv.date } : {}),
                ...(next.key === 'pv_sorti' ? { pv_number: adv.num, pv_date: adv.date } : {}),
              }), () => setAdv({ num: '', date: today(), note: '' }))}>Passer à « {next.label} »</Button>
            </div>
          )}
        </section>

        {/* Prestations */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-semibold text-dark">Prestations de la commande</h3>
            <Button variant="outline" size="sm" isLoading={busy} onClick={() => run(() => api.sync(id))}><FiRefreshCw className="mr-1" />Synchroniser les volumes</Button>
          </div>
          <div className="overflow-x-auto border border-gray-200 rounded-lg">
            <table className="w-full text-sm">
              <thead className="bg-green-50 text-gray-600"><tr>
                {['Prestation', 'Suivi', 'Avancement', 'PU HT', 'Montant HT', ''].map((h) => <th key={h} className="text-left py-2 px-3 font-medium">{h}</th>)}
              </tr></thead>
              <tbody>
                {o.lines.map((l: any) => {
                  const done = Number(l.quantity_done), plan = Number(l.quantity_planned);
                  const p = plan > 0 ? Math.min(100, Math.round((done / plan) * 100)) : null;
                  const m = l.metrics || {};
                  return (
                    <tr key={l.id} className="border-t border-gray-100 align-top">
                      <td className="py-2 px-3"><p className="font-medium">{l.label}</p><p className="text-xs text-gray-500">{SERVICES[l.service_type]}{l.invoiced && ' · facturée'}</p></td>
                      <td className="py-2 px-3">
                        <select disabled={l.invoiced} className="text-xs border rounded px-1 py-1" value={l.tracking_mode}
                          onChange={(e) => run(() => api.updateLine(l.id, { tracking_mode: e.target.value }))}>
                          <option value="auto">Auto</option><option value="manual">Manuel</option></select>
                        <select disabled={l.invoiced} className="text-xs border rounded px-1 py-1 ml-1" value={l.billing_basis}
                          onChange={(e) => run(() => api.updateLine(l.id, { billing_basis: e.target.value }))}>
                          <option value="done">Facturer réalisé</option><option value="planned">Facturer prévu</option></select>
                      </td>
                      <td className="py-2 px-3 min-w-[190px]">
                        {l.tracking_mode === 'manual' && !l.invoiced ? (
                          <div className="flex gap-1 items-center">
                            <input type="number" defaultValue={done} className="w-20 border rounded px-1 py-1 text-xs" onBlur={(e) => Number(e.target.value) !== done && run(() => api.updateLine(l.id, { quantity_done: e.target.value }))} />
                            <span>/</span>
                            <input type="number" defaultValue={plan} className="w-20 border rounded px-1 py-1 text-xs" onBlur={(e) => Number(e.target.value) !== plan && run(() => api.updateLine(l.id, { quantity_planned: e.target.value }))} />
                          </div>
                        ) : <p>{fmtNum(done)}{plan > 0 && ` / ${fmtNum(plan)}`} <span className="text-gray-500">{l.unit_label}</span></p>}
                        {p !== null && <div className="h-1.5 bg-gray-100 rounded mt-1"><div className="h-1.5 bg-primary rounded" style={{ width: `${p}%` }} /></div>}
                        {(m.delivery_rate !== undefined) && <p className="text-[11px] text-gray-500 mt-1">Livraison {m.delivery_rate}% · Lecture {m.read_rate}% · Échecs {fmtNum(l.quantity_failed)}</p>}
                        {m.contracts !== undefined && <p className="text-[11px] text-gray-500 mt-1">{fmtNum(m.contracts)} contrat(s) · {Object.entries(m.by_method || {}).map(([k, v]) => `${k}: ${v}`).join(', ')}</p>}
                      </td>
                      <td className="py-2 px-3">
                        {l.invoiced ? fmtNum(l.unit_price_ht) : <input type="number" defaultValue={Number(l.unit_price_ht)} className="w-20 border rounded px-1 py-1 text-xs"
                          onBlur={(e) => Number(e.target.value) !== Number(l.unit_price_ht) && run(() => api.updateLine(l.id, { unit_price_ht: e.target.value }))} />}
                      </td>
                      <td className="py-2 px-3 font-medium whitespace-nowrap">{fmtMoney(l.amount_ht)}</td>
                      <td className="py-2 px-3">{!l.invoiced && <button className="text-error" title="Retirer" onClick={() => confirm('Retirer cette prestation ?') && run(() => api.removeLine(l.id))}><FiTrash2 /></button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mt-3 grid grid-cols-2 md:grid-cols-6 gap-2 items-end bg-gray-50 rounded-lg p-3">
            <div className="md:col-span-2"><label className={lbl}>Ajouter une prestation</label>
              <select className={inp} value={nl.service_type} onChange={(e) => setNl({ ...nl, service_type: e.target.value, tracking_mode: e.target.value === 'application_sur_mesure' ? 'manual' : 'auto' })}>
                {Object.entries(SERVICES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
            <div><label className={lbl}>Libellé</label><input className={inp} value={nl.label} onChange={(e) => setNl({ ...nl, label: e.target.value })} /></div>
            <div><label className={lbl}>PU HT</label><input type="number" className={inp} value={nl.unit_price_ht} onChange={(e) => setNl({ ...nl, unit_price_ht: e.target.value })} /></div>
            <div><label className={lbl}>Qté prévue</label><input type="number" className={inp} value={nl.quantity_planned} onChange={(e) => setNl({ ...nl, quantity_planned: e.target.value })} /></div>
            <Button isLoading={busy} onClick={() => run(() => api.addLine(id, { ...nl, label: nl.label || SERVICES[nl.service_type], unit_label: UNITS[nl.service_type] }),
              () => setNl({ ...nl, label: '', unit_price_ht: '', quantity_planned: '' }))}>Ajouter</Button>
          </div>
        </section>

        {/* Facturation */}
        <section>
          <div className="flex flex-wrap items-center justify-between mb-2 gap-2">
            <h3 className="font-semibold text-dark">Factures</h3>
            <div className="flex gap-2">
              <Button size="sm" isLoading={busy} onClick={() => run(() => api.invoices(id, { mode: 'combined' }))}><FiFileText className="mr-1" />Facture unique</Button>
              <Button size="sm" variant="outline" isLoading={busy} onClick={() => run(() => api.invoices(id, { mode: 'per_line' }))}>Une facture par prestation</Button>
            </div>
          </div>
          {o.invoices.length ? (
            <div className="space-y-2">{o.invoices.map((i: any) => (
              <div key={i.id} className="flex flex-wrap items-center justify-between gap-2 border border-gray-200 rounded-lg px-3 py-2 text-sm">
                <div><b>{i.invoice_number}</b> <span className="text-gray-500">· émise le {fmtDate(i.issue_date)} · échéance {fmtDate(i.due_date)}</span></div>
                <div className="flex items-center gap-3"><span className="font-medium">{fmtMoney(i.total_amount)}</span>
                  <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100">{i.status}</span>
                  {i.pdf_path && <a className="text-primary underline" target="_blank" href={mediaUrl(i.pdf_path)}>PDF</a>}
                  <button className="text-primary" title="Envoyer par email" onClick={() => run(() => api.sendInvoice(i.id))}><FiMail /></button></div>
              </div>))}</div>
          ) : <p className="text-sm text-gray-500">Aucune facture émise.</p>}
        </section>

        {/* Règlements */}
        <section>
          <h3 className="font-semibold text-dark mb-2">Règlements</h3>
          {o.payments.map((p: any) => (
            <div key={p.id} className="flex justify-between text-sm border-b border-gray-100 py-1.5">
              <span>{fmtDate(p.paid_at)} · {p.method}{p.reference && ` · ${p.reference}`}</span><b>{fmtMoney(p.amount)}</b></div>))}
          <div className="grid grid-cols-2 md:grid-cols-6 gap-2 items-end mt-3 bg-gray-50 rounded-lg p-3">
            <div><label className={lbl}>Montant</label><input type="number" className={inp} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></div>
            <div><label className={lbl}>Mode</label>
              <select className={inp} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
                {['virement', 'espèces', 'orange_money', 'mtn_momo', 'chèque'].map((m) => <option key={m}>{m}</option>)}</select></div>
            <div><label className={lbl}>Réf. transaction</label><input className={inp} value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></div>
            <div><label className={lbl}>Date</label><input type="date" className={inp} value={pay.paid_at} onChange={(e) => setPay({ ...pay, paid_at: e.target.value })} /></div>
            <div><label className={lbl}>Facture</label>
              <select className={inp} value={pay.invoice_id} onChange={(e) => setPay({ ...pay, invoice_id: e.target.value })}>
                <option value="">— globale —</option>{o.invoices.map((i: any) => <option key={i.id} value={i.id}>{i.invoice_number}</option>)}</select></div>
            <Button isLoading={busy} onClick={() => run(() => api.addPayment(id, pay), () => setPay({ ...pay, amount: '', reference: '' }))}>Enregistrer</Button>
          </div>
        </section>

        {/* Documents */}
        <section>
          <h3 className="font-semibold text-dark mb-2">Pièces jointes (BC / PV)</h3>
          <div className="space-y-1">{o.documents.map((d: any) => (
            <a key={d.id} target="_blank" href={mediaUrl(d.file_path)} className="flex items-center gap-2 text-sm text-primary underline">
              <FiFileText />{d.doc_type.toUpperCase()} — {d.file_name}</a>))}</div>
          <div className="flex gap-2 mt-2">
            {['bc', 'pv', 'autre'].map((t) => (
              <label key={t} className="inline-flex items-center gap-1 text-sm px-3 py-1.5 border border-gray-300 rounded-lg cursor-pointer hover:bg-gray-50">
                <FiUpload />{t.toUpperCase()}
                <input type="file" accept="application/pdf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) run(() => api.upload(id, t, f)); e.target.value = ''; }} />
              </label>))}
          </div>
        </section>

        {/* Historique */}
        <section>
          <h3 className="font-semibold text-dark mb-2">Historique</h3>
          <ul className="text-xs text-gray-500 space-y-1">{o.history.map((h: any, i: number) => (
            <li key={i}>{new Date(h.changed_at).toLocaleString('fr-FR')} — {h.from_status ? `${h.from_status} → ` : ''}<b>{h.to_status}</b>{h.note && ` (${h.note})`}</li>))}</ul>
        </section>
      </div>
    </Shell>
  );
}

function Shell({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex justify-end" onClick={onClose}>
      <div className="bg-white w-full max-w-4xl h-full overflow-y-auto shadow-2xl relative" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} className="absolute top-4 right-4 text-gray-400 hover:text-dark z-10"><FiX size={22} /></button>
        {children}
      </div>
    </div>
  );
}
