'use client';
import Cookies from 'js-cookie';   // ← cohérent avec page.tsx (auth par cookie, pas localStorage)
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// ---------------------------------------------------------------- CONFIG
const API_BASE =
  process.env.NEXT_PUBLIC_API_URL || 'https://api.numericexport.com/api/v1';

const IMPORTS_URL    = `${API_BASE}/imports`;
const TEMPLATES_URL  = `${API_BASE}/templates/client`;       // ← même route que page.tsx
const SENDERS_URL    = `${API_BASE}/whatsapp/my-numbers`;    // ← même route que page.tsx

function getToken() {
  if (typeof window === 'undefined') return null;
  return Cookies.get('token');   // ← était localStorage.getItem('token') ❌
}

// ------------------------------------------------------------------------

const ACTIVE = ['queued', 'ingesting', 'processing'];
const STATUS_LABEL = {
  uploaded: 'À configurer',
  queued: 'En file d\'attente',
  ingesting: 'Lecture du fichier',
  processing: 'Création des contacts',
  completed: 'Terminé',
  failed: 'Échec',
  cancelled: 'Annulé',
};
const STATUS_TONE = {
  uploaded: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
  queued: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
  ingesting: 'bg-sky-100 text-sky-900 dark:bg-sky-900/40 dark:text-sky-100',
  processing: 'bg-sky-100 text-sky-900 dark:bg-sky-900/40 dark:text-sky-100',
  completed: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-100',
  failed: 'bg-red-100 text-red-900 dark:bg-red-900/40 dark:text-red-100',
  cancelled: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
};
const ROLE_TONE = {
  phone: { head: 'bg-sky-100 text-sky-900 dark:bg-sky-900/50 dark:text-sky-100', cell: 'bg-sky-50 dark:bg-sky-950/40' },
  name: { head: 'bg-violet-100 text-violet-900 dark:bg-violet-900/50 dark:text-violet-100', cell: 'bg-violet-50 dark:bg-violet-950/40' },
  template: { head: 'bg-rose-100 text-rose-900 dark:bg-rose-900/50 dark:text-rose-100', cell: 'bg-rose-50 dark:bg-rose-950/40' },
  var: { head: 'bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-100', cell: 'bg-amber-50 dark:bg-amber-950/40' },
};

const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600';
const btnPrimary = `inline-flex items-center justify-center rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-300 ${focus}`;
const btnGhost = `inline-flex items-center justify-center rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800 ${focus}`;
const inputCls = `w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 ${focus}`;

const nf = (n) => Number(n || 0).toLocaleString('fr-FR');
const formatBytes = (b) => {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} Go`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} Mo`;
  return `${Math.max(1, Math.round(b / 1024))} Ko`;
};
const formatDate = (d) => (d ? new Date(d).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }) : '');

// ---------------------------------------------------------------- API
function authHeaders() {
  const t = getToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${IMPORTS_URL}${path}`, {
    method,
    headers: { ...authHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.message || `Erreur ${res.status}`);
  return data;
}

// fetch ne donne pas la progression d'envoi : XMLHttpRequest, indispensable pour un fichier de plusieurs centaines de Mo
function uploadFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${IMPORTS_URL}/upload`);
    const t = getToken();
    if (t) xhr.setRequestHeader('Authorization', `Bearer ${t}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* réponse non JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && data.success !== false) resolve(data);
      else reject(new Error(data.message || (xhr.status === 413 ? 'Fichier trop volumineux' : `Erreur ${xhr.status}`)));
    };
    xhr.onerror = () => reject(new Error('Connexion interrompue pendant l\'envoi du fichier'));
    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

async function loadList(url, pick) {
  try {
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) return null;
    const json = await res.json();
    const arr = Array.isArray(json) ? json : Object.values(json).find(Array.isArray);
    if (!arr) return null;
    const out = [...new Set(arr.map(pick).filter(Boolean))];
    return out.length ? out : null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- Petits composants
function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-800 dark:text-slate-100">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-xs text-slate-500 dark:text-slate-400">{hint}</span> : null}
    </label>
  );
}

function ColumnSelect({ value, onChange, columns, optional, id }) {
  return (
    <select id={id} className={inputCls} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{optional ? 'Aucune' : 'Choisir une colonne'}</option>
      {columns.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

function ListOrText({ value, onChange, options, placeholder }) {
  if (options) {
    return (
      <select className={inputCls} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choisir</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  return <input className={inputCls} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />;
}

function Steps({ step }) {
  const items = ['Fichier', 'Colonnes', 'Envoi'];
  return (
    <ol className="flex items-center gap-4 text-sm" aria-label="Étapes de l'import">
      {items.map((label, i) => {
        const n = i + 1;
        const state = n === step ? 'current' : n < step ? 'done' : 'todo';
        return (
          <li key={label} className="flex items-center gap-2" aria-current={state === 'current' ? 'step' : undefined}>
            <span className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${
              state === 'todo' ? 'bg-slate-100 text-slate-500 dark:bg-slate-800' : 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
            }`}>{n}</span>
            <span className={state === 'todo' ? 'text-slate-500' : 'font-medium text-slate-900 dark:text-slate-100'}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------- Assistant
function Wizard({ onDone, onClose }) {
  const [step, setStep] = useState(1);
  const [upload, setUpload] = useState(null);
  const [progress, setProgress] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);

  const [phone, setPhone] = useState('');
  const [nameCol, setNameCol] = useState('');
  const [vars, setVars] = useState([]);
  const [templateMode, setTemplateMode] = useState('single');
  const [templateCol, setTemplateCol] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [sender, setSender] = useState('');
  const [campaignName, setCampaignName] = useState('');
  const [launchMode, setLaunchMode] = useState('draft');
  const [scheduledAt, setScheduledAt] = useState('');
  const [templates, setTemplates] = useState(null);
  const [senders, setSenders] = useState(null);
  const [tplInfo, setTplInfo] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const columns = upload ? upload.columns : [];

  const handleFile = useCallback(async (file) => {
    if (!file) return;
    setError('');
    setUploading(true);
    setProgress(0);
    try {
      const res = await uploadFile(file, setProgress);
      const sug = res.suggested || {};
      setUpload(res);
      setPhone(sug.phone_column || '');
      setNameCol(sug.name_column || '');
      setTemplateCol(sug.template_column || '');
      setVars(res.columns.filter((c) => c !== sug.phone_column && c !== sug.name_column && c !== sug.template_column));
      setCampaignName(res.file_name.replace(/\.[^.]+$/, ''));
      setStep(2);
    } catch (e) {
      setError(e.message);
    } finally {
      setUploading(false);
    }
  }, []);

  // Listes de templates et de numéros, chargées à l'arrivée sur l'étape 3
  useEffect(() => {
    if (step !== 3) return;
    loadList(TEMPLATES_URL, (t) => (typeof t === 'string' ? t : t.name || t.template_name)).then(setTemplates);
    loadList(SENDERS_URL, (s) => (typeof s === 'string' ? s : s.phone_number || s.phone || s.number)).then(setSenders);
  }, [step]);

  // Nombre de variables attendues par le template (indication, pas un blocage : un template à en-tête PDF peut n'avoir qu'une valeur)
  useEffect(() => {
    if (step !== 3 || templateMode !== 'single' || !templateName.trim()) { setTplInfo(null); return undefined; }
    const t = setTimeout(() => {
      api(`/template-info?name=${encodeURIComponent(templateName.trim())}`).then(setTplInfo).catch(() => setTplInfo(null));
    }, 400);
    return () => clearTimeout(t);
  }, [step, templateMode, templateName]);

  const rolesOf = useCallback((col) => {
    const roles = [];
    if (col === phone) roles.push({ tone: 'phone', label: 'Téléphone' });
    if (col === nameCol) roles.push({ tone: 'name', label: 'Nom' });
    if (templateMode === 'column' && col === templateCol) roles.push({ tone: 'template', label: 'Template' });
    const i = vars.indexOf(col);
    if (i >= 0) roles.push({ tone: 'var', label: `{{${i + 1}}}` });
    return roles;
  }, [phone, nameCol, templateMode, templateCol, vars]);

  const availableVars = useMemo(() => columns.filter((c) => c !== phone && !vars.includes(c)), [columns, phone, vars]);

  const moveVar = (i, dir) => setVars((v) => {
    const j = i + dir;
    if (j < 0 || j >= v.length) return v;
    const copy = [...v];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  });

  const scheduleOk = launchMode !== 'scheduled' || (scheduledAt && new Date(scheduledAt).getTime() > Date.now() + 60000);
  const step3Ok =
    (templateMode === 'single' ? templateName.trim() : templateCol) && sender.trim() && campaignName.trim() && scheduleOk;

  const submit = async () => {
    setSubmitting(true);
    setError('');
    try {
      await api(`/${upload.batch_id}/start`, {
        method: 'POST',
        body: {
          phone_column: phone,
          name_column: nameCol || null,
          variable_columns: vars,
          template_mode: templateMode,
          template_name: templateMode === 'single' ? templateName.trim() : null,
          template_column: templateMode === 'column' ? templateCol : null,
          sender_phone: sender.trim(),
          campaign_name: campaignName.trim(),
          launch_mode: launchMode,
          scheduled_at: launchMode === 'scheduled' ? new Date(scheduledAt).toISOString() : null,
        },
      });
      onDone();
    } catch (e) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const close = async () => {
    if (upload) await api(`/${upload.batch_id}`, { method: 'DELETE' }).catch(() => {});
    onClose();
  };

  return (
    <section className="rounded-lg border border-slate-200 p-6 dark:border-slate-700" aria-label="Nouvel import">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <Steps step={step} />
        <button type="button" className={btnGhost} onClick={close}>Fermer</button>
      </div>

      {error ? <p role="alert" className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200">{error}</p> : null}

      {step === 1 && (
        <div>
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); handleFile(e.dataTransfer.files[0]); }}
            className={`flex flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-14 text-center ${
              dragOver ? 'border-sky-500 bg-sky-50 dark:bg-sky-950/30' : 'border-slate-300 dark:border-slate-600'
            }`}
          >
            {uploading ? (
              <div className="w-full max-w-sm" aria-live="polite">
                <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
                  <div className="h-full bg-sky-600 transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
                </div>
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">
                  {progress < 1 ? `Envoi du fichier : ${Math.round(progress * 100)} %` : 'Analyse du fichier…'}
                </p>
              </div>
            ) : (
              <>
                <p className="text-base font-medium text-slate-900 dark:text-slate-100">Déposez votre fichier CSV ici</p>
                <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                  Plusieurs millions de lignes acceptés. Depuis Excel : Enregistrer sous, puis CSV UTF-8.
                </p>
                <button type="button" className={`${btnPrimary} mt-5`} onClick={() => fileRef.current && fileRef.current.click()}>
                  Choisir un fichier
                </button>
              </>
            )}
            <input ref={fileRef} type="file" accept=".csv,.txt,.tsv,text/csv" className="sr-only" onChange={(e) => handleFile(e.target.files[0])} />
          </div>
        </div>
      )}

      {step === 2 && upload && (
        <div className="space-y-6">
          <div>
            <h3 className="text-base font-medium text-slate-900 dark:text-slate-100">{upload.file_name}</h3>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {formatBytes(upload.file_size)}, environ {nf(upload.estimated_rows)} lignes
            </p>
          </div>

          <div className="overflow-x-auto rounded-md border border-slate-200 dark:border-slate-700">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr>
                  {columns.map((c) => {
                    const roles = rolesOf(c);
                    const tone = roles.length ? ROLE_TONE[roles[0].tone].head : 'bg-slate-50 text-slate-700 dark:bg-slate-800 dark:text-slate-200';
                    return (
                      <th key={c} className={`whitespace-nowrap px-3 py-2 font-medium ${tone}`}>
                        <div>{c}</div>
                        <div className="mt-0.5 min-h-[1rem] text-xs font-normal">{roles.map((r) => r.label).join(' ')}</div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {upload.preview.map((row, i) => (
                  <tr key={i} className="border-t border-slate-100 dark:border-slate-800">
                    {columns.map((c) => {
                      const roles = rolesOf(c);
                      return (
                        <td key={c} className={`max-w-[16rem] truncate whitespace-nowrap px-3 py-1.5 text-slate-800 dark:text-slate-200 ${roles.length ? ROLE_TONE[roles[0].tone].cell : ''}`}>
                          {row[c]}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Colonne du téléphone">
              <ColumnSelect value={phone} onChange={setPhone} columns={columns} />
            </Field>
            <Field label="Colonne du nom (facultatif)">
              <ColumnSelect value={nameCol} onChange={setNameCol} columns={columns} optional />
            </Field>
          </div>

          <div>
            <p className="mb-1 text-sm font-medium text-slate-800 dark:text-slate-100">Variables du template, dans l'ordre</p>
            <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
              La première colonne remplit {'{{1}}'}, la deuxième {'{{2}}'}, etc. Un lien PDF est envoyé comme document joint.
              Les cellules vides en fin de ligne sont ignorées.
            </p>
            {vars.length === 0 ? <p className="mb-3 text-sm text-slate-500">Aucune variable : le message sera identique pour tous.</p> : null}
            <ul className="mb-3 space-y-2">
              {vars.map((c, i) => (
                <li key={c} className="flex items-center gap-2 rounded-md border border-slate-200 px-3 py-1.5 text-sm dark:border-slate-700">
                  <span className="w-12 font-medium text-amber-800 dark:text-amber-200">{`{{${i + 1}}}`}</span>
                  <span className="flex-1 truncate text-slate-800 dark:text-slate-100">{c}</span>
                  <button type="button" className={btnGhost} onClick={() => moveVar(i, -1)} disabled={i === 0} aria-label={`Monter ${c}`}>Monter</button>
                  <button type="button" className={btnGhost} onClick={() => moveVar(i, 1)} disabled={i === vars.length - 1} aria-label={`Descendre ${c}`}>Descendre</button>
                  <button type="button" className={btnGhost} onClick={() => setVars((v) => v.filter((x) => x !== c))} aria-label={`Retirer ${c}`}>Retirer</button>
                </li>
              ))}
            </ul>
            {availableVars.length > 0 ? (
              <select
                className={`${inputCls} max-w-xs`}
                value=""
                onChange={(e) => e.target.value && setVars((v) => [...v, e.target.value])}
                aria-label="Ajouter une variable"
              >
                <option value="">Ajouter une colonne</option>
                {availableVars.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            ) : null}
          </div>

          <div className="flex justify-end gap-3">
            <button type="button" className={btnPrimary} disabled={!phone} onClick={() => setStep(3)}>Continuer</button>
          </div>
        </div>
      )}

      {step === 3 && upload && (
        <div className="space-y-6">
          <fieldset>
            <legend className="mb-2 text-sm font-medium text-slate-800 dark:text-slate-100">Template</legend>
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-sm text-slate-800 dark:text-slate-100">
                <input type="radio" name="tplmode" checked={templateMode === 'single'} onChange={() => setTemplateMode('single')} />
                Un seul template pour tout le fichier
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-800 dark:text-slate-100">
                <input type="radio" name="tplmode" checked={templateMode === 'column'} onChange={() => setTemplateMode('column')} />
                Le fichier indique le template sur chaque ligne (une campagne par template)
              </label>
            </div>
            <div className="mt-3 max-w-md">
              {templateMode === 'single' ? (
                <>
                  <ListOrText value={templateName} onChange={setTemplateName} options={templates} placeholder="Nom exact du template approuvé" />
                  {tplInfo ? (
                    <p className={`mt-1 text-xs ${tplInfo.exists ? 'text-slate-500 dark:text-slate-400' : 'text-red-700 dark:text-red-300'}`}>
                      {!tplInfo.exists
                        ? 'Ce template n\'existe pas ou n\'est pas approuvé.'
                        : `Le corps du template attend ${tplInfo.variable_count} variable(s). Vous en avez choisi ${vars.length}.`}
                    </p>
                  ) : null}
                </>
              ) : (
                <ColumnSelect value={templateCol} onChange={setTemplateCol} columns={columns} />
              )}
            </div>
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Numéro émetteur">
              <ListOrText value={sender} onChange={setSender} options={senders} placeholder="+237..." />
            </Field>
            <Field label="Nom de la campagne" hint={templateMode === 'column' ? 'Le nom du template est ajouté à la fin pour chaque campagne.' : undefined}>
              <input className={inputCls} value={campaignName} onChange={(e) => setCampaignName(e.target.value)} maxLength={200} />
            </Field>
          </div>

          <fieldset>
            <legend className="mb-2 text-sm font-medium text-slate-800 dark:text-slate-100">Envoi</legend>
            <div className="space-y-2">
              {[
                ['draft', 'Créer en brouillon, je lancerai ensuite'],
                ['now', 'Lancer dès que l\'import est terminé'],
                ['scheduled', 'Programmer l\'envoi'],
              ].map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm text-slate-800 dark:text-slate-100">
                  <input type="radio" name="launch" checked={launchMode === value} onChange={() => setLaunchMode(value)} />
                  {label}
                </label>
              ))}
            </div>
            {launchMode === 'scheduled' ? (
              <input type="datetime-local" className={`${inputCls} mt-3 max-w-xs`} value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} aria-label="Date et heure d'envoi" />
            ) : null}
          </fieldset>

          <div className="flex justify-between gap-3">
            <button type="button" className={btnGhost} onClick={() => setStep(2)}>Retour</button>
            <button type="button" className={btnPrimary} disabled={!step3Ok || submitting} onClick={submit}>
              {submitting ? 'Démarrage…' : 'Démarrer l\'import'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- Suivi
function BatchRow({ batch, open, onToggle, onChanged }) {
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    api(`/${batch.id}`).then((d) => alive && setDetail(d)).catch((e) => alive && setErr(e.message));
    return () => { alive = false; };
  }, [open, batch.id, batch.status]);

  const act = async (fn, confirmMsg) => {
    if (confirmMsg && !window.confirm(confirmMsg)) return;
    setBusy(true);
    setErr('');
    try { await fn(); await onChanged(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const pct = batch.status === 'processing' && batch.valid_rows > 0
    ? Math.min(100, Math.round((batch.moved_rows / batch.valid_rows) * 100))
    : null;
  const draftCampaigns = detail ? detail.campaigns.filter((c) => c.status === 'draft').length : 0;

  return (
    <li className="py-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={onToggle} className={`min-w-0 flex-1 text-left ${focus}`} aria-expanded={open}>
          <span className="block truncate text-sm font-medium text-slate-900 dark:text-slate-100">{batch.file_name}</span>
          <span className="block text-xs text-slate-500 dark:text-slate-400">{formatDate(batch.created_at)}, {formatBytes(batch.file_size)}</span>
        </button>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_TONE[batch.status] || ''}`}>{STATUS_LABEL[batch.status] || batch.status}</span>
      </div>

      {ACTIVE.includes(batch.status) ? (
        <div className="mt-3" aria-live="polite">
          <div className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
            role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct === null ? undefined : pct}>
            <div className={`h-full bg-sky-600 ${pct === null ? 'w-1/3 animate-pulse' : 'transition-[width]'}`} style={pct === null ? undefined : { width: `${pct}%` }} />
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {batch.status === 'processing'
              ? `${nf(batch.moved_rows)} sur ${nf(batch.valid_rows)} contacts créés`
              : batch.total_rows > 0 ? `${nf(batch.total_rows)} lignes lues` : 'Préparation…'}
          </p>
        </div>
      ) : null}

      {batch.status === 'completed' ? (
        <p className="mt-2 text-sm text-slate-700 dark:text-slate-200">
          {nf(batch.inserted_rows)} contacts importés
          {batch.invalid_rows > 0 ? `, ${nf(batch.invalid_rows)} lignes rejetées` : ''}
          {batch.valid_rows > batch.inserted_rows ? `, ${nf(batch.valid_rows - batch.inserted_rows)} doublons ou numéros en liste noire ignorés` : ''}
        </p>
      ) : null}
      {batch.status === 'failed' && batch.error_message ? <p className="mt-2 text-sm text-red-700 dark:text-red-300">{batch.error_message}</p> : null}
      {err ? <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{err}</p> : null}

      {open ? (
        <div className="mt-3 space-y-3 rounded-md bg-slate-50 p-4 text-sm dark:bg-slate-800/50">
          {detail ? (
            <>
              {detail.campaigns.length > 0 ? (
                <ul className="space-y-1">
                  {detail.campaigns.map((c) => (
                    <li key={c.campaign_id} className="flex justify-between gap-3 text-slate-800 dark:text-slate-100">
                      <span className="truncate">{c.name}</span>
                      <span className="shrink-0 text-slate-500 dark:text-slate-400">{nf(c.total_contacts)} contacts, {c.status}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-slate-500">Aucune campagne créée pour l'instant.</p>}
              {detail.batch.warnings && detail.batch.warnings.length > 0 ? (
                <ul className="text-amber-800 dark:text-amber-200">{detail.batch.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
              ) : null}
              {detail.batch.rejects_sample && detail.batch.rejects_sample.length > 0 ? (
                <details>
                  <summary className="cursor-pointer text-slate-700 dark:text-slate-200">Exemples de lignes rejetées</summary>
                  <ul className="mt-2 space-y-0.5 text-xs text-slate-600 dark:text-slate-300">
                    {detail.batch.rejects_sample.map((r, i) => (
                      <li key={i}>{r.line ? `Ligne ${nf(r.line)} : ` : ''}{r.reason}{r.value ? ` (${r.value})` : ''}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          ) : <p className="text-slate-500">Chargement…</p>}

          <div className="flex flex-wrap gap-2 pt-1">
            {ACTIVE.includes(batch.status) ? (
              <button type="button" className={btnGhost} disabled={busy} onClick={() => act(() => api(`/${batch.id}/cancel`, { method: 'POST' }), 'Annuler cet import ?')}>Annuler</button>
            ) : null}
            {batch.status === 'failed' ? (
              <button type="button" className={btnGhost} disabled={busy} onClick={() => act(() => api(`/${batch.id}/retry`, { method: 'POST' }))}>Réessayer</button>
            ) : null}
            {batch.status === 'completed' && draftCampaigns > 0 ? (
              <button type="button" className={btnPrimary} disabled={busy}
                onClick={() => act(() => api(`/${batch.id}/launch`, { method: 'POST', body: {} }), `Lancer ${draftCampaigns} campagne(s) maintenant ?`)}>
                Lancer {draftCampaigns > 1 ? `les ${draftCampaigns} campagnes` : 'la campagne'}
              </button>
            ) : null}
            {!ACTIVE.includes(batch.status) ? (
              <button type="button" className={btnGhost} disabled={busy} onClick={() => act(() => api(`/${batch.id}`, { method: 'DELETE' }), 'Supprimer cet import de la liste ? Les campagnes créées sont conservées.')}>Supprimer</button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- Page
export default function ImportsPage() {
  const [showWizard, setShowWizard] = useState(false);
  const [batches, setBatches] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [openId, setOpenId] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const r = await api('?limit=30');
      setBatches(r.batches);
      setLoadError('');
    } catch (e) {
      setLoadError(e.message);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const hasActive = batches.some((b) => ACTIVE.includes(b.status));
  useEffect(() => {
    if (!hasActive) return undefined;
    const t = setInterval(refresh, 2500);
    return () => clearInterval(t);
  }, [hasActive, refresh]);

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Imports de contacts</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Chargez un fichier CSV volumineux, il est traité en arrière-plan.</p>
        </div>
        {!showWizard ? <button type="button" className={btnPrimary} onClick={() => setShowWizard(true)}>Nouvel import</button> : null}
      </header>

      {showWizard ? (
        <Wizard
          onClose={() => { setShowWizard(false); refresh(); }}
          onDone={() => { setShowWizard(false); refresh(); }}
        />
      ) : null}

      {loadError ? <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200">{loadError}</p> : null}

      {loaded && batches.length === 0 && !loadError ? (
        <p className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">Aucun import pour l'instant. Cliquez sur « Nouvel import » pour charger votre premier fichier.</p>
      ) : (
        <ul className="divide-y divide-slate-200 dark:divide-slate-700">
          {batches.map((b) => (
            <BatchRow key={b.id} batch={b} open={openId === b.id} onToggle={() => setOpenId(openId === b.id ? null : b.id)} onChanged={refresh} />
          ))}
        </ul>
      )}
    </main>
  );
}
