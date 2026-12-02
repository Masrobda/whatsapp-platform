'use client';
// dashboard/app/dashboard/prestations/page.tsx
import { useCallback, useEffect, useState } from 'react';
import Card, { CardHeader, CardTitle, CardContent } from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import { FiPlus, FiDownload, FiSearch, FiChevronLeft, FiChevronRight } from 'react-icons/fi';
import {
  prestationsAPI as api, STATUSES, SERVICES, PAY_BADGE, STATUS_CLS, fmtMoney, fmtDate, periodRange, downloadBlob, inp, lbl,
} from '@/lib/prestations';
import OrderModal from './OrderModal';
import CreateOrderModal from './CreateOrderModal';
import ReportsTab from './ReportsTab';
import AutoPlansTab from './AutoPlansTab';

const TABS = [
  ['registre', 'Registre'], ['kanban', 'Kanban'], ['analytics', 'Analytics'],
  ['rapports', 'Point hebdo client'], ['auto', 'Automatisation'],
] as const;
const PRESETS = [['week', 'Semaine'], ['month', 'Mois'], ['year', 'Année'], ['all', 'Tout'], ['custom', 'Personnalisé']];

export default function PrestationsPage() {
  const [tab, setTab] = useState<string>('registre');
  const [clients, setClients] = useState<any[]>([]);
  const [f, setF] = useState({ preset: 'year', cs: '', ce: '', client_id: '', service_type: '', status: '', payment_status: '', search: '' });
  const [orders, setOrders] = useState<any[]>([]);
  const [pg, setPg] = useState({ total: 0, page: 1, limit: 20, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [ana, setAna] = useState<any>(null);

  const apiFilters = useCallback((page = 1, limit = 20) => {
    const { start, end } = periodRange(f.preset, f.cs, f.ce);
    return { start_date: start, end_date: end, client_id: f.client_id, service_type: f.service_type, status: f.status,
      payment_status: f.payment_status, search: f.search, page, limit };
  }, [f]);

  const load = useCallback(async (page = 1) => {
    setLoading(true);
    try {
      const r = await api.list(apiFilters(page, tab === 'kanban' ? 500 : 20));
      setOrders(r.orders || []); setPg(r.pagination);
    } catch (e) { console.error(e); } finally { setLoading(false); }
  }, [apiFilters, tab]);

  useEffect(() => { api.clients().then((r) => setClients(r.clients || [])).catch(() => {}); }, []);
  useEffect(() => { if (tab === 'registre' || tab === 'kanban') load(1); /* eslint-disable-next-line */ }, [tab, f.preset, f.cs, f.ce, f.client_id, f.service_type, f.status, f.payment_status]);
  useEffect(() => {
    if (tab !== 'analytics') return;
    const { start, end } = periodRange(f.preset === 'all' ? 'year' : f.preset, f.cs, f.ce);
    api.analytics({ start, end }).then(setAna).catch(() => {});
  }, [tab, f.preset, f.cs, f.ce]);

  const exportCsv = async (extra: any = {}) => {
    const { start, end } = periodRange(f.preset, f.cs, f.ce);
    const blob = await api.exportCSV({ start_date: start, end_date: end, client_id: f.client_id, service_type: f.service_type,
      status: f.status, payment_status: f.payment_status, search: f.search, ...extra });
    downloadBlob(blob, `prestations_${new Date().toISOString().slice(0, 10)}.csv`);
  };

  const showFilters = tab !== 'rapports' && tab !== 'auto';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-dark">Suivi des prestations</h1>
          <p className="text-gray-500 mt-1">Commandes, exécution, facturation et encaissements</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => exportCsv()}><FiDownload className="mr-2" />Export CSV</Button>
          <Button onClick={() => setCreating(true)}><FiPlus className="mr-2" />Nouvelle commande</Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 border-b border-gray-200">
        {TABS.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${tab === k ? 'border-primary text-primary' : 'border-transparent text-gray-500 hover:text-dark'}`}>{l}</button>
        ))}
      </div>

      {showFilters && (
        <Card><CardContent>
          <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
            <div><label className={lbl}>Client</label>
              <select className={inp} value={f.client_id} onChange={(e) => setF({ ...f, client_id: e.target.value })}>
                <option value="">Tous</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
              </select></div>
            <div><label className={lbl}>Prestation</label>
              <select className={inp} value={f.service_type} onChange={(e) => setF({ ...f, service_type: e.target.value })}>
                <option value="">Toutes</option>{Object.entries(SERVICES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select></div>
            <div><label className={lbl}>Statut opérationnel</label>
              <select className={inp} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
                <option value="">Tous</option>{STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select></div>
            <div><label className={lbl}>Paiement</label>
              <select className={inp} value={f.payment_status} onChange={(e) => setF({ ...f, payment_status: e.target.value })}>
                <option value="">Tous</option>{Object.entries(PAY_BADGE).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select></div>
            <div><label className={lbl}>Recherche</label>
              <div className="flex gap-1">
                <Input type="text" placeholder="Réf, BC, PV, client…" value={f.search}
                  onChange={(e) => setF({ ...f, search: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && load(1)} />
                <Button onClick={() => load(1)}><FiSearch /></Button>
              </div></div>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {PRESETS.map(([k, l]) => (
              <button key={k} onClick={() => setF({ ...f, preset: k })}
                className={`px-3 py-1.5 text-sm rounded-lg border ${f.preset === k ? 'bg-primary text-white border-primary' : 'bg-white border-gray-300 hover:bg-gray-50'}`}>{l}</button>
            ))}
            {f.preset === 'custom' && (<>
              <input type="date" className={inp + ' !w-40'} value={f.cs} onChange={(e) => setF({ ...f, cs: e.target.value })} />
              <input type="date" className={inp + ' !w-40'} value={f.ce} onChange={(e) => setF({ ...f, ce: e.target.value })} />
            </>)}
            <button className="ml-auto text-sm text-primary underline" onClick={() => exportCsv({ status: 'pv_sorti', payment_status: '', unpaid: '1' })}>
              Extraire : PV sortis non payés
            </button>
          </div>
        </CardContent></Card>
      )}

      {tab === 'registre' && (
        <Card>
          <CardHeader><CardTitle>Commandes ({pg.total})</CardTitle></CardHeader>
          <CardContent>
            {loading ? <Spinner /> : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="border-b border-gray-200 text-left text-gray-500">
                      {['Réf', 'Client', 'Intitulé', 'Services', 'Période', 'Statut', 'Paiement', 'Total TTC', 'Encaissé', 'Solde'].map((h) => <th key={h} className="py-3 px-3 font-medium whitespace-nowrap">{h}</th>)}
                    </tr></thead>
                    <tbody>
                      {orders.map((o) => {
                        const bal = Number(o.total_ttc) - Number(o.amount_paid); const pb = PAY_BADGE[o.payment_status];
                        return (
                          <tr key={o.id} onClick={() => setOpenId(o.id)} className="border-b border-gray-100 hover:bg-green-50/50 cursor-pointer">
                            <td className="py-3 px-3 font-semibold text-primary whitespace-nowrap">{o.reference}</td>
                            <td className="py-3 px-3">{o.company_name}</td>
                            <td className="py-3 px-3 max-w-[220px] truncate">{o.title}</td>
                            <td className="py-3 px-3"><div className="flex flex-wrap gap-1">{(o.services || []).map((s: string) => <span key={s} className="px-2 py-0.5 bg-gray-100 rounded-full text-xs whitespace-nowrap">{SERVICES[s]}</span>)}</div></td>
                            <td className="py-3 px-3 whitespace-nowrap text-gray-500">{fmtDate(o.period_start)} → {fmtDate(o.period_end)}</td>
                            <td className="py-3 px-3"><span className={`px-2 py-1 rounded-full text-xs whitespace-nowrap ${STATUS_CLS[o.status]}`}>{STATUSES.find((s) => s.key === o.status)?.label}</span></td>
                            <td className="py-3 px-3"><span className={`px-2 py-1 rounded-full text-xs ${pb.cls}`}>{pb.label}</span></td>
                            <td className="py-3 px-3 whitespace-nowrap font-medium">{fmtMoney(o.total_ttc)}</td>
                            <td className="py-3 px-3 whitespace-nowrap">{fmtMoney(o.amount_paid)}</td>
                            <td className={`py-3 px-3 whitespace-nowrap font-medium ${bal > 0 ? 'text-error' : 'text-green-600'}`}>{fmtMoney(bal)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {!orders.length && <p className="text-center text-gray-500 py-10">Aucune commande trouvée</p>}
                </div>
                <div className="flex items-center justify-between mt-4 pt-4 border-t border-gray-200">
                  <p className="text-sm text-gray-500">Page {pg.page} sur {pg.totalPages || 1}</p>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" disabled={pg.page <= 1} onClick={() => load(pg.page - 1)}><FiChevronLeft /></Button>
                    <Button variant="outline" size="sm" disabled={pg.page >= pg.totalPages} onClick={() => load(pg.page + 1)}><FiChevronRight /></Button>
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {tab === 'kanban' && (loading ? <Spinner /> : (
        <div className="grid grid-cols-1 md:grid-cols-5 gap-3 items-start">
          {STATUSES.map((s) => {
            const col = orders.filter((o) => o.status === s.key);
            return (
              <div key={s.key} className="bg-green-50/60 rounded-xl p-2 min-h-[200px]">
                <div className="flex items-center justify-between px-2 py-2">
                  <span className="text-sm font-semibold text-dark">{s.label}</span>
                  <span className="text-xs bg-primary text-white rounded-full px-2 py-0.5">{col.length}</span>
                </div>
                <div className="space-y-2">
                  {col.map((o) => (
                    <button key={o.id} onClick={() => setOpenId(o.id)} className="w-full text-left bg-white rounded-lg border border-gray-200 p-3 hover:shadow-md transition">
                      <div className="flex justify-between items-start"><span className="text-xs font-semibold text-primary">{o.reference}</span>
                        <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${PAY_BADGE[o.payment_status].cls}`}>{PAY_BADGE[o.payment_status].label}</span></div>
                      <p className="text-sm font-medium text-dark mt-1 truncate">{o.company_name}</p>
                      <p className="text-xs text-gray-500 truncate">{o.title}</p>
                      <p className="text-sm font-semibold mt-2">{fmtMoney(o.total_ttc)}</p>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ))}

      {tab === 'analytics' && <Analytics data={ana} />}
      {tab === 'rapports' && <ReportsTab clients={clients} />}
      {tab === 'auto' && <AutoPlansTab clients={clients} onCreated={() => load(1)} />}

      {openId && <OrderModal id={openId} onClose={() => setOpenId(null)} onChanged={() => load(pg.page)} />}
      {creating && <CreateOrderModal clients={clients} onClose={() => setCreating(false)} onCreated={(id: string) => { setCreating(false); load(1); setOpenId(id); }} />}
    </div>
  );
}

const Spinner = () => <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" /></div>;

function Analytics({ data }: { data: any }) {
  if (!data) return <Spinner />;
  const k = data.kpis;
  const cards = [
    ['CA engagé (BC)', k.engaged], ['CA réalisé (PV émis)', k.realized], ['CA encaissé', k.collected], ['Reste à recouvrer', k.outstanding],
  ];
  const maxSvc = Math.max(1, ...data.services.map((s: any) => s.amount_ttc));
  const maxM = Math.max(1, ...data.monthly.map((m: any) => Math.max(m.engaged, m.collected)));
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {cards.map(([l, v], i) => (
          <Card key={l as string}><CardContent>
            <p className="text-xs text-gray-500">{l}</p>
            <p className={`text-xl font-bold mt-1 ${i === 3 ? 'text-error' : 'text-primary'}`}>{fmtMoney(v)}</p>
          </CardContent></Card>
        ))}
      </div>
      <div className="grid md:grid-cols-3 gap-4">
        <Card className="md:col-span-2">
          <CardHeader><CardTitle>Ventilation par service</CardTitle></CardHeader>
          <CardContent><div className="space-y-3">
            {data.services.map((s: any) => (
              <div key={s.service_type}>
                <div className="flex justify-between text-sm"><span>{SERVICES[s.service_type]} <span className="text-gray-400">· {s.orders} cmd · {new Intl.NumberFormat('fr-FR').format(s.volume)} unités</span></span><span className="font-medium">{fmtMoney(s.amount_ttc)}</span></div>
                <div className="h-2 bg-gray-100 rounded mt-1"><div className="h-2 bg-primary rounded" style={{ width: `${(s.amount_ttc / maxSvc) * 100}%` }} /></div>
              </div>
            ))}
            {!data.services.length && <p className="text-sm text-gray-500">Aucune donnée</p>}
          </div></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Performance de recouvrement</CardTitle></CardHeader>
          <CardContent>
            <p className="text-4xl font-bold text-primary">{data.recovery.avg_days ?? '–'}<span className="text-base font-normal text-gray-500"> jours</span></p>
            <p className="text-sm text-gray-500 mt-2">Délai moyen entre la sortie du PV et le règlement complet ({data.recovery.paid_orders} commande(s) soldée(s)).</p>
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader><CardTitle>Engagé vs encaissé par mois</CardTitle></CardHeader>
        <CardContent>
          <div className="flex items-end gap-3 h-44">
            {data.monthly.map((m: any) => (
              <div key={m.month} className="flex-1 flex flex-col items-center gap-1">
                <div className="flex items-end gap-1 h-36 w-full justify-center">
                  <div title={fmtMoney(m.engaged)} className="w-1/3 bg-green-200 rounded-t" style={{ height: `${(m.engaged / maxM) * 100}%` }} />
                  <div title={fmtMoney(m.collected)} className="w-1/3 bg-primary rounded-t" style={{ height: `${(m.collected / maxM) * 100}%` }} />
                </div>
                <span className="text-[10px] text-gray-500">{m.month}</span>
              </div>
            ))}
          </div>
          <div className="flex gap-4 text-xs text-gray-500 mt-2"><span><i className="inline-block w-3 h-3 bg-green-200 mr-1" />Engagé</span><span><i className="inline-block w-3 h-3 bg-primary mr-1" />Encaissé</span></div>
        </CardContent>
      </Card>
    </div>
  );
}
