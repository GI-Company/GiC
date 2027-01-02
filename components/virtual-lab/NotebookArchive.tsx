'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { BookMarked, Download, RefreshCw, Trash2 } from 'lucide-react';
import { AUTH_STORAGE_KEY } from '@/lib/browser-session';
import { formatInstrumentNumber, instrumentSeries, instrumentSeriesLabel, instrumentStatistics, matchedInstrumentSeries, recordedTimeRange, type Reading, type InstrumentImport } from '@/lib/virtual-lab-instruments';
import {
  availableSlot, capacity, snapshotEntryLimit, differences, encodeSnapshot, matchesImport, snapshotStore,
  ambiguousLabels, comparableReadings, type Dataset, type NotebookEntry, type Snapshot, type SnapshotMeta,
} from '@/lib/virtual-lab-snapshots';

const field = 'mt-1 block w-full min-w-0 rounded-lg border border-slate-300 bg-white p-2.5 text-base font-normal text-slate-900';
const button = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50';
const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
const date = (s:string) => new Date(s).toLocaleString();

function ReadingSummary({ snapshot }: { snapshot:Snapshot }) {
  const [index,setIndex] = useState(0);
  const series = useMemo(() => instrumentSeries(snapshot.dataset?.readings ?? []), [snapshot]);
  if (!series.length) return null;
  const stats = instrumentStatistics(series[index]);
  return <div className="mt-3 rounded-lg bg-slate-50 p-3 text-xs">
    <label className="font-semibold">Saved readings · UNKNOWN provenance
      <select value={index} onChange={e=>setIndex(Number(e.target.value))} className={field}>
        {series.map(([r],i)=><option key={i} value={i}>{instrumentSeriesLabel(r)}</option>)}
      </select>
    </label>
    {snapshot.dataset && ambiguousLabels(snapshot.dataset, series[index][0]) &&
      <p className="mt-2 text-amber-900">This older snapshot may combine missing and supplied labels in the same series. Reimport the source file to verify these statistics.</p>}
    <p className="mt-2 break-words">{stats.count} samples · Mean {formatInstrumentNumber(stats.mean)} · Range {formatInstrumentNumber(stats.min)} to {formatInstrumentNumber(stats.max)}</p>
    <p>{snapshot.dataset?.rejected} source rows rejected</p>
  </div>;
}

function Review({snapshot,index,select}:{snapshot:Snapshot;index:number;select:(index:number)=>void}) {
  const entry = snapshot.events[index];
  const [copyView,setCopyView] = useState<'closed'|'manual'|'failed'>('closed');
  const filename = 'virtual-lab-' + snapshot.id + '.json';
  function download() {
    setCopyView('closed');
    try {
      const url = URL.createObjectURL(new Blob([snapshot.body],{type:'application/json'}));
      try {
        const link=document.createElement('a');
        link.href=url; link.download=filename; link.click();
      } finally { setTimeout(()=>URL.revokeObjectURL(url),1000); }
    } catch { setCopyView('failed'); }
  }
  return <article className="min-w-0 break-words rounded-xl border border-slate-200 bg-white p-4">
    <p className="text-xs font-semibold text-emerald-800">SHA-256 matched · {snapshot.events.length} entries</p>
    {snapshot.events.length === snapshotEntryLimit && <p className="mt-2 text-sm font-medium text-amber-900">
      {snapshot.omitted === undefined
        ? 'This snapshot reached the notebook limit. The number of earlier entries omitted is unknown.'
        : 'Earlier entries omitted: ' + snapshot.omitted + '.'}
    </p>}
    <h5 className="mt-1 font-semibold">{snapshot.title}</h5>
    <p className="text-xs text-slate-600">{snapshot.project} · {date(snapshot.created_at)}</p>
    <label className="mt-4 block text-sm font-semibold">Inspect entry
      <select className={field} value={index} onChange={e=>select(Number(e.target.value))}>
        {snapshot.events.map((e,i)=><option key={i} value={i}>{i+1}. {e.kind} · {date(e.time)}</option>)}
      </select>
    </label>
    <p className="mt-3 text-xs font-semibold text-amber-900">{entry.state}</p>
    <p className="mt-1 whitespace-pre-wrap text-sm">{entry.summary}</p>
    <details className="mt-2 text-xs"><summary className="cursor-pointer py-2 font-semibold">Recorded data and checksum</summary>
      <p className="break-all font-mono">{snapshot.sha256}</p>
      <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(entry.payload,null,2)}</pre>
    </details>
    <ReadingSummary snapshot={snapshot}/>
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" className={button} onClick={download}><Download size={15}/> Download JSON</button>
      <button type="button" className={button} aria-expanded={copyView !== 'closed'}
        onClick={()=>setCopyView(copyView === 'closed' ? 'manual' : 'closed')}>Copy JSON manually</button>
    </div>
    {copyView !== 'closed' && <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
      {copyView === 'failed' && <p role="alert">The download could not start.</p>}
      <p>Copy the JSON below and save it as <code className="break-all">{filename}</code>.</p>
      <label className="mt-2 block font-semibold">Copy snapshot JSON
        <textarea readOnly rows={6} value={snapshot.body} onFocus={event=>event.currentTarget.select()}
          className={field+' font-mono text-sm'} />
      </label>
    </div>}
  </article>;
}

type View = { snapshot:Snapshot; index:number };
function readingCounts(dataset: Snapshot['dataset']) {
  return dataset ? `${dataset.readings.length} accepted · ${dataset.rejected} rejected` : 'No readings attached';
}

function timeSummary(rows: Reading[]) {
  const range = recordedTimeRange(rows);
  if (!range) return 'No time recorded';
  const {min, max, timed} = range;
  const bounds = min === max ? formatInstrumentNumber(min)
    : `${formatInstrumentNumber(min)} to ${formatInstrumentNumber(max)}`;
  const coverage = timed === rows.length ? '' : ` (${timed} of ${rows.length} timed)`;
  return `Recorded time: ${bounds}${coverage}`;
}

function sampleSummary(rows: Reading[]) {
  const {count, mean} = instrumentStatistics(rows);
  return `${count} ${count === 1 ? 'sample' : 'samples'} · Mean ${formatInstrumentNumber(mean)} · ${timeSummary(rows)}`;
}

function MatchedReadings({a,b}: {a:Dataset; b:Dataset}) {
  const first = useMemo(() => comparableReadings(a), [a]);
  const second = useMemo(() => comparableReadings(b), [b]);
  return <>
    {(first.length !== a.readings.length || second.length !== b.readings.length) &&
      <p className="mt-2 text-amber-900">Comparison skips older series with channel “default” or unit “unspecified” because those labels may stand for missing data. Reimport the original files to compare them.</p>}
    <SeriesComparison a={first} b={second}/>
  </>;
}

function SeriesComparison({a,b}: {a:Reading[]; b:Reading[]}) {
  const pairs = useMemo(() => matchedInstrumentSeries(a,b), [a,b]);
  const [index,setIndex] = useState(0);
  if (!pairs.length) return <p className="mt-2">No comparable channel and unit match exactly across both snapshots.</p>;
  const {left,right} = pairs[index];
  return <div className="mt-3">
    <label className="block font-semibold">Compare channel and unit
      <select className={field} value={index} onChange={e=>setIndex(Number(e.target.value))}>
        {pairs.map(({left:[row]},i)=><option key={i} value={i}>{instrumentSeriesLabel(row)}</option>)}
      </select>
    </label>
    <p className="mt-1 text-xs">Exact matches only. Each mean uses all accepted samples for this channel and unit, including those without a time. Check time units and starting points before comparing. Samples are not time-aligned.</p>
    <div aria-live="polite" aria-atomic="true" className="mt-2 break-words">
      <p>A: {sampleSummary(left)}</p>
      <p>B: {sampleSummary(right)}</p>
    </div>
  </div>;
}

function Comparison({a,b}:{a:View;b:View}) {
  const first = a.snapshot.dataset, second = b.snapshot.dataset;
  return <>
    <EntryComparison a={a} b={b}/>
    <section aria-label="Attached readings" className="rounded-xl bg-slate-50 p-3 text-sm">
      <h5 className="font-semibold">Attached readings · All channels</h5>
      <p>A: {readingCounts(first)}</p>
      <p>B: {readingCounts(second)}</p>
      <p className="mt-2 text-xs text-slate-700">Entry comparisons exclude attached readings.
        {((first?.rejected ?? 0) > 0 || (second?.rejected ?? 0) > 0) &&
          <strong className="text-amber-900"> Statistics exclude rejected rows.</strong>}
      </p>
      {first && second && <MatchedReadings key={a.snapshot.id + ':' + b.snapshot.id}
        a={first} b={second}/>}
    </section>
  </>;
}

function EntryComparison({a,b}:{a:View;b:View}) {
  const left=a.snapshot.events[a.index], right=b.snapshot.events[b.index];
  if (left.kind!==right.kind || left.state!==right.state)
    return <p className="text-sm">Choose two entries of the same kind and evidence status to compare fields.</p>;
  const changes=differences(left.payload,right.payload);
  if (!changes.length) return <p className="text-sm">These two entries have identical recorded payloads.</p>;
  return <div className="min-w-0 rounded-xl border border-blue-100 bg-white p-3">
    <p className="mb-2 text-sm font-semibold">Changed fields · {left.kind}</p>
    <table className="w-full table-fixed break-words text-left text-xs">
      <thead><tr><th className="p-2">Field</th><th className="p-2">A</th><th className="p-2">B</th></tr></thead>
      <tbody>{changes.slice(0,50).map((d,i)=><tr key={i} className="border-t border-slate-100 align-top">
        <th className="p-2 font-medium">{d.field}</th><td className="p-2">{d.before}</td><td className="bg-blue-50 p-2">{d.after}</td>
      </tr>)}</tbody>
    </table>
    <p className="mt-2 text-xs text-slate-600">{changes.length > 50 ? 'Showing the first 50 differences. ' : ''}Arrays show the first changed index, starting at zero, and both lengths if they differ.</p>
  </div>;
}

type Props = {token:string; entries:NotebookEntry[]; omitted:number; instrument:InstrumentImport|null; fileHash:string};
export default function NotebookArchive({token,entries,omitted,instrument,fileHash}:Props) {
  const [rows,setRows] = useState<SnapshotMeta[]|null>(null);
  const [project,setProject]=useState(''), [title,setTitle]=useState('');
  const [include,setInclude]=useState(false);
  const [filter,setFilter]=useState('');
  const [a,setA]=useState<View|null>(null), [b,setB]=useState<View|null>(null);
  const [confirm,setConfirm]=useState('');
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [status,setStatus]=useState('');
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>{pending.current?.abort(); pending.current=null;},[]);
  useEffect(()=>{setInclude(false);},[instrument,entries]);
  const projects=Array.from(new Set(rows?.map(r=>r.project))).sort();
  const visible=rows?.filter(row=>!filter || row.project===filter) ?? [];
  const attachable=instrument && matchesImport(entries,fileHash);
  function current() {
    try { return JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)||'null')?.access_token===token; }
    catch { return false; }
  }
  // Only commit a result to the mounted notebook with its original account.
  async function perform(work:(store:ReturnType<typeof snapshotStore>)=>Promise<()=>void>) {
    if (pending.current) return;
    const controller=new AbortController();
    pending.current=controller;
    const timer=setTimeout(()=>controller.abort(),20000);
    setBusy(true); setError(''); setStatus(''); setConfirm('');
    try {
      if (!current()) throw new Error('Session changed. Reload Virtual Lab to reopen your archive.');
      const commit=await work(snapshotStore(token,controller.signal));
      controller.signal.throwIfAborted();
      if (!current()) throw new Error('Session changed. Reload Virtual Lab.');
      commit();
    } catch (cause) {
      if (pending.current===controller) setError(controller.signal.aborted
        ? 'Request interrupted. Refresh history to check the outcome.'
        : cause instanceof Error ? cause.message : 'Could not access saved research.');
    } finally {
      clearTimeout(timer);
      if (pending.current===controller) { pending.current=null; setBusy(false); }
    }
  }
  function refresh() {
    void perform(async store=>{
      const list=await store.list();
      return ()=>{setRows(list); setA(null); setB(null); setFilter(''); setStatus('History refreshed.');};
    });
  }
  function save() {
    void perform(async store=>{
      const data=await encodeSnapshot(project,title,entries,{omitted, dataset:include && attachable && instrument
        ? {sourceHash:fileHash, labelEncoding:'empty-for-missing', readings:instrument.readings, rejected:instrument.rejected} : undefined});
      const {snapshot: saved, existingHistory} = await store.save(data, availableSlot(rows ?? []));
      return ()=>{
        setRows(existingHistory ?? [saved, ...(rows ?? [])]);
        setTitle(''); setInclude(false); setFilter(saved.project);
        setA(null); setB(null);
        setStatus(existingHistory
          ? 'An identical copy of “' + saved.title + '” is already in this project.'
          : 'Saved “' + saved.title + '” with ' + entries.length + ' entries.');
      };
    });
  }
  function open(id:string,side:'A'|'B') {
    void perform(async store=>{
      const snapshot=await store.open(id);
      return ()=>{
        const view={snapshot,index:snapshot.events.length-1};
        if (side==='A') {setA(view);setB(null);setProject(snapshot.project);}
        else setB(view);
        setStatus('Opened '+side+' · '+snapshot.title);
      };
    });
  }
  function remove(id:string) {
    void perform(async store=>{
      const deleted=await store.remove(id);
      return ()=>{
        setRows((rows??[]).filter(r=>r.id!==id)); setFilter('');
        if (a?.snapshot.id===id) {setA(null);setB(null);}
        if (b?.snapshot.id===id) setB(null);
        setStatus(deleted ? 'Deleted the saved snapshot. Your current session is unchanged.' : 'Snapshot already absent or inaccessible. Refresh history to check.');
      };
    });
  }
  return <section data-ph-no-capture="true" data-ph-mask="true" aria-label="Saved research"
    className="min-w-0 space-y-4 rounded-2xl border border-blue-200 bg-blue-50/50 p-4 text-slate-900 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h4 className="flex items-center gap-2 font-semibold"><BookMarked size={19} className="text-blue-700"/> Saved research</h4>
      <button type="button" className={button} disabled={busy} onClick={refresh}><RefreshCw size={15}/>{rows?'Refresh history':'Open project history'}</button>
    </div>
    <p className="text-sm leading-6 text-slate-700">Keep a dated copy in your GIC account. Saving sends all current notebook entries, including added notes, settings and import metadata such as filenames, to Supabase. Original files stay local. Use nonconfidential data only. To save identical entries again, choose a new title.</p>
    <p role="status" className="break-words text-sm font-medium text-blue-900">{busy?'Working…':status}</p>
    {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    {rows && <fieldset disabled={busy} className="min-w-0 space-y-4">
      <form className="space-y-3" onSubmit={e=>{e.preventDefault();save();}}>
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          <label className="min-w-0 text-sm font-semibold">Project name<input className={field} required maxLength={80} list="lab-project-names" value={project} onChange={e=>setProject(e.target.value)} placeholder="New or existing project"/></label>
          <datalist id="lab-project-names">{projects.map(p=><option key={p} value={p}/>)}</datalist>
          <label className="min-w-0 text-sm font-semibold">Snapshot title<input className={field} required maxLength={100} value={title} onChange={e=>setTitle(e.target.value)} placeholder="Name this run"/></label>
        </div>
        {attachable && instrument && <label className="flex min-h-11 items-center gap-3 text-sm">
          <input type="checkbox" checked={include} onChange={e=>setInclude(e.target.checked)}/>
          Include {instrument.readings.length} parsed readings from the latest import (times, values, channels and units).
        </label>}
        <div className="flex flex-wrap items-center gap-3">
          <button className={primary} disabled={!entries.length || rows.length>=capacity} type="submit">Save snapshot ({entries.length} entries)</button>
          <span className="text-xs text-slate-600">{rows.length} of {capacity} saved · 2 MB each</span>
        </div>
        {!entries.length && <p className="text-sm">Add a note or run an experiment to save a new snapshot.</p>}
        <p className="text-xs leading-5 text-slate-600">Access requires an active qualifying plan. Download copies before your plan ends. Clearing a session leaves saved copies intact.</p>
      </form>
      {rows.length>0 && <div className="space-y-3 border-t border-blue-200 pt-4">
        <label className="block text-sm font-semibold">Project history<select className={field} value={filter} onChange={e=>{
          setFilter(e.target.value); if(e.target.value)setProject(e.target.value); setA(null);setB(null);setConfirm('');
        }}><option value="">All projects</option>{projects.map(p=><option key={p}>{p}</option>)}</select></label>
        <div className="max-h-72 space-y-2 overflow-auto">
          {visible.map(row=><div key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3">
            <div className="min-w-0 break-words text-sm"><strong>{row.title}</strong><p className="text-xs text-slate-600">{row.project} · {date(row.created_at)}</p></div>
            {confirm===row.id ? <div className="flex flex-wrap items-center gap-2 text-sm">
              Delete permanently?<button className={button} type="button" onClick={()=>setConfirm('')}>Cancel</button>
              <button type="button" className="min-h-11 rounded-lg bg-red-700 px-3 font-semibold text-white" onClick={()=>remove(row.id)}>Delete snapshot</button>
            </div> : <div className="flex flex-wrap gap-1">
              <button className={button} type="button" onClick={()=>open(row.id,'A')}>{a?.snapshot.id===row.id?'Viewing A':'Open A'}</button>
              {a && a.snapshot.id!==row.id && <button className={button} type="button" onClick={()=>open(row.id,'B')}>{b?.snapshot.id===row.id?'Viewing B':'Compare B'}</button>}
              <button className={button} type="button" aria-label={'Delete '+row.title} onClick={()=>setConfirm(row.id)}><Trash2 size={16}/></button>
            </div>}
          </div>)}
        </div>
      </div>}
      {a && <>
        <p className="text-sm">Read-only review. Select another snapshot to compare. Checksums confirm bytes only, not the source or scientific validity.</p>
        <div className={'grid min-w-0 gap-3 '+(b?'xl:grid-cols-2':'')}>
          <div className="min-w-0"><p className="mb-1 text-xs font-bold text-blue-800">A · BASELINE</p><Review key={a.snapshot.id} {...a} select={index=>setA({...a,index})}/></div>
          {b && <div className="min-w-0"><p className="mb-1 text-xs font-bold text-blue-800">B · COMPARISON</p><Review key={b.snapshot.id} {...b} select={index=>setB({...b,index})}/></div>}
        </div>
        {b && <Comparison a={a} b={b}/>}
      </>}
    </fieldset>}
  </section>;
}
