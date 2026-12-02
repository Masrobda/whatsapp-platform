'use client';
// dashboard/app/dashboard/prestations/ReportsTab.tsx — FNC-02 : point hebdomadaire client (email uniquement)
import { useCallback, useEffect, useState } from 'react';
import Card, { CardHeader, CardTitle, CardContent } from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import { FiSend, FiFileText, FiTrash2, FiEye } from 'react-icons/fi';
import { prestationsAPI as api, fmtMoney, fmtDate, mediaUrl, today, daysAgo, inp, lbl } from '@/lib/prestations';

const DAYS = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const split = (s: string) => s.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

export default function ReportsTab({ clients }: { clients: any[] }) {
  const [clientId, setClientId] = useState('');
  const [range, setRange] = useState({ start: daysAgo(6), end: today() });
  const [emails, setEmails] = useState('');
  const [reports, setReports] = useState<any[]>([]);
  const [schedules, setSchedules] = useState<any[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const [sch, setSch] = useState({ client_id: '', weekday: 1, hour: 8, emails: '' });

  const refresh = useCallback(() => {
    api.reports(clientId || undefined).then((r) => setReports(r.reports || [])).catch(() => {});
    api.schedules().then((r) => setSchedules(r.schedules || [])).catch(() => {});
  }, [clientId]);
  useEffect(refresh, [refresh]);

  const preview = async (id: string) => {
    try { const blob = await api.previewReport(id); window.open(URL.createObjectURL(blob), '_blank'); }
    catch (e: any) { setMsg({ ok: false, t: e.message }); }
  };

  const generate = async (send: boolean) => {
    if (!clientId) return setMsg({ ok: false, t: 'Sélectionnez un client' });
    setBusy(send ? 'send' : 'gen'); setMsg(null);
    try {
      const { report } = await api.genReport({ client_id: clientId, start: range.start, end: range.end });
      if (send) {
        const r = await api.sendReport(report.id, { emails: split(emails) });
        setMsg({ ok: true, t: `Email envoyé à : ${r.to.join(', ')}` });
      } else { window.open(mediaUrl(report.pdf_path), '_blank'); setMsg({ ok: true, t: 'Rapport généré (utilisez « Aperçu email » pour voir le message)' }); }
      refresh();
    } catch (e: any) { setMsg({ ok: false, t: e.message }); } finally { setBusy(''); }
  };

  const resend = async (id: string) => {
    try { const r = await api.sendReport(id, { emails: split(emails) }); setMsg({ ok: true, t: `Email envoyé à : ${r.to.join(', ')}` }); refresh(); }
    catch (e: any) { setMsg({ ok: false, t: e.message }); }
  };

  const addSchedule = async () => {
    if (!sch.client_id) return setMsg({ ok: false, t: 'Client requis pour la planification' });
    try {
      await api.addSchedule({ client_id: sch.client_id, weekday: sch.weekday, hour: sch.hour, channels: ['email'], emails: split(sch.emails) });
      refresh(); setMsg({ ok: true, t: 'Envoi hebdomadaire programmé' });
    } catch (e: any) { setMsg({ ok: false, t: e.message }); }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>Générer / envoyer le point d'avancement</CardTitle></CardHeader>
        <CardContent>
          <div className="grid md:grid-cols-4 gap-3">
            <div className="md:col-span-2"><label className={lbl}>Client</label>
              <select className={inp} value={clientId} onChange={(e) => setClientId(e.target.value)}>
                <option value="">Sélectionner…</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}</select></div>
            <div><label className={lbl}>Du</label><input type="date" className={inp} value={range.start} onChange={(e) => setRange({ ...range, start: e.target.value })} /></div>
            <div><label className={lbl}>Au</label><input type="date" className={inp} value={range.end} onChange={(e) => setRange({ ...range, end: e.target.value })} /></div>
            <div className="md:col-span-4"><label className={lbl}>Destinataires (vide = email du client ; séparez par des virgules)</label>
              <input className={inp} placeholder="a@socadel.cm, b@socadel.cm" value={emails} onChange={(e) => setEmails(e.target.value)} /></div>
          </div>
          <div className="flex flex-wrap justify-end gap-2 mt-4">
            <Button variant="outline" isLoading={busy === 'gen'} onClick={() => generate(false)}><FiFileText className="mr-2" />Générer le PDF</Button>
            <Button isLoading={busy === 'send'} onClick={() => generate(true)}><FiSend className="mr-2" />Générer et envoyer par email</Button>
          </div>
          {msg && <p className={`mt-3 text-sm ${msg.ok ? 'text-green-700' : 'text-error'}`}>{msg.t}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Envoi hebdomadaire automatique (email)</CardTitle></CardHeader>
        <CardContent>
          <div className="grid md:grid-cols-6 gap-2 items-end">
            <div className="md:col-span-2"><label className={lbl}>Client</label>
              <select className={inp} value={sch.client_id} onChange={(e) => setSch({ ...sch, client_id: e.target.value })}>
                <option value="">Sélectionner…</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}</select></div>
            <div><label className={lbl}>Jour</label><select className={inp} value={sch.weekday} onChange={(e) => setSch({ ...sch, weekday: Number(e.target.value) })}>{DAYS.map((x, i) => <option key={x} value={i}>{x}</option>)}</select></div>
            <div><label className={lbl}>Heure</label><select className={inp} value={sch.hour} onChange={(e) => setSch({ ...sch, hour: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{h}h</option>)}</select></div>
            <div className="md:col-span-2"><label className={lbl}>Destinataires</label><input className={inp} placeholder="vide = email du client" value={sch.emails} onChange={(e) => setSch({ ...sch, emails: e.target.value })} /></div>
          </div>
          <div className="mt-3"><Button onClick={addSchedule}>Programmer</Button></div>
          <div className="mt-4 divide-y divide-gray-100">
            {schedules.map((s) => (
              <div key={s.id} className="flex items-center justify-between py-2 text-sm">
                <span><b>{s.company_name}</b> · chaque {DAYS[s.weekday].toLowerCase()} à {s.hour}h{s.last_run_at && <span className="text-gray-400"> · dernier envoi {new Date(s.last_run_at).toLocaleDateString('fr-FR')}</span>}</span>
                <button className="text-error" onClick={() => api.delSchedule(s.id).then(refresh)}><FiTrash2 /></button>
              </div>))}
            {!schedules.length && <p className="text-sm text-gray-500">Aucune planification.</p>}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Rapports générés</CardTitle></CardHeader>
        <CardContent>
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr className="border-b text-left text-gray-500">{['Client', 'Période', 'En cours', 'Livrées', 'Encaissé', 'Envoi', ''].map((h) => <th key={h} className="py-2 px-2 font-medium">{h}</th>)}</tr></thead>
            <tbody>{reports.map((r) => (
              <tr key={r.id} className="border-b border-gray-100">
                <td className="py-2 px-2">{r.company_name}</td><td className="py-2 px-2 whitespace-nowrap">{fmtDate(r.period_start)} → {fmtDate(r.period_end)}</td>
                <td className="py-2 px-2">{r.in_progress}</td><td className="py-2 px-2">{r.delivered}</td><td className="py-2 px-2">{fmtMoney(r.collected)}</td>
                <td className="py-2 px-2 text-xs">{r.sent_at ? new Date(r.sent_at).toLocaleDateString('fr-FR') : '-'}</td>
                <td className="py-2 px-2 whitespace-nowrap flex gap-3 items-center">
                  <a className="text-primary underline" target="_blank" href={mediaUrl(r.pdf_path)}>PDF</a>
                  <button className="text-primary" title="Aperçu de l'email" onClick={() => preview(r.id)}><FiEye /></button>
                  <button className="text-primary" title="Envoyer par email" onClick={() => resend(r.id)}><FiSend /></button></td>
              </tr>))}</tbody>
          </table>{!reports.length && <p className="text-center text-gray-500 py-6">Aucun rapport</p>}</div>
        </CardContent>
      </Card>
    </div>
  );
}
