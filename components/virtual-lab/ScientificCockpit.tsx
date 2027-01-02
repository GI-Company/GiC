
'use client';
import { snapshotEntryLimit as notebookLimit } from '@/lib/virtual-lab-snapshots';
import dynamic from 'next/dynamic';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { labSettingsHash, parseLabSettings, takeLabSettings, type SharedLabSettings } from '@/lib/lab-sharing';
import { Activity, Atom, Database, Download, FlaskConical, Microscope, ShieldCheck, Sparkles } from 'lucide-react';
import VirtualLabWorkbench from './VirtualLabWorkbench';
import { calculateIsotopeEnvelope, type MassSpectrum } from '@/lib/virtual-lab-mass-spec';
import { formatInstrumentNumber, parseInstrumentBytes, instrumentStatistics, instrumentSeries, instrumentSeriesLabel, instrumentPlotSamples, instrumentHorizontalAxis, instrumentAxisFraction, type Reading, type InstrumentImport } from '@/lib/virtual-lab-instruments';

const MultiScaleWorld=dynamic(()=>import('./MultiScaleWorld'),{ssr:false,loading:()=> <div className="rounded-xl bg-slate-100 p-8 text-sm">Initializing world navigator…</div>});
const RhodopsinWorkbench=dynamic(()=>import('./RhodopsinWorkbench'));
const OpticalSandbox=dynamic(()=>import('./OpticalSandbox'));
const NotebookArchive=dynamic(()=>import('./NotebookArchive'));
const EvidenceLedgerPanel=dynamic(()=>import('./EvidenceLedgerPanel'));
export type CockpitTab='simulation'|'structure'|'rhodopsin'|'mass'|'instrument'|'optics'|'notebook';
type Tab = CockpitTab;

type Event={id:string;kind:string;state:'SIMULATED'|'UNKNOWN'|'INFERRED';summary:string;time:string;payload:unknown};
const tabs:Array<{id:Tab;label:string;subtitle:string}>=[
 {id:'structure',label:'Multi-scale world',subtitle:'Tissue → cell → protein'},
 {id:'rhodopsin',label:'RHO simulator',subtitle:'Assumed folding kinetics'},
 {id:'simulation',label:'Reference & AI',subtitle:'RK4 · Google Gemini'},
 {id:'optics',label:'Optical cockpit',subtitle:'Synthetic frames · packets'},
 {id:'mass',label:'Virtual mass spec',subtitle:'Isotope convolution'},
 {id:'instrument',label:'Instrument analysis',subtitle:'Local CSV and JSONL'},
 {id:'notebook',label:'Evidence notebook',subtitle:'Source and context'}
];
function download(name:string,data:string,type='application/json'){
 const url=URL.createObjectURL(new Blob([data],{type})),anchor=document.createElement('a');
 anchor.href=url;anchor.download=name;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function sha256(text:string){
 const bytes=new TextEncoder().encode(text),hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
 return Array.from(hash,v=>v.toString(16).padStart(2,'0')).join('');
}
function IsotopePlot({spectrum}:{spectrum:MassSpectrum}){
 const peaks=spectrum.peaks,min=peaks[0]?.mz??0,max=peaks[peaks.length-1]?.mz??1,span=Math.max(0.2,max-min);
 return <figure className="min-w-0 rounded-xl bg-slate-950 p-3 sm:p-5">
  <svg viewBox="0 0 800 270" className="w-full" role="img" aria-label="Calculated isotopic peak intensity versus mass-to-charge ratio">
   {[0,25,50,75,100].map(v=><g key={v}><line x1="50" x2="770" y1={230-v*1.9} y2={230-v*1.9} stroke="#334155"/><text x="42" y={234-v*1.9} textAnchor="end" fill="#cbd5e1" fontSize="12">{v}%</text></g>)}
   {peaks.map(p=>{const x=50+(p.mz-min)/span*715;return <line key={p.nominal_shift} x1={x} x2={x} y1="230" y2={230-p.relative_intensity*1.9} stroke="#38bdf8" strokeWidth="4"/>;})}
   <text x="50" y="258" fill="#cbd5e1" fontSize="12">{min.toFixed(4)} m/z</text><text x="770" y="258" textAnchor="end" fill="#cbd5e1" fontSize="12">{max.toFixed(4)} m/z</text>
  </svg>
  <figcaption className="mt-2 text-xs text-slate-300">SIMULATED precursor isotope envelope. No physical mass-spectrometry signal is being captured.</figcaption>
 </figure>;
}
function ImportedSignal({entries}:{entries:Reading[]}){
 const seriesLabel=instrumentSeriesLabel(entries[0]);
 const {coordinate, missing}=instrumentHorizontalAxis(entries);
 const axisLabel=missing ? 'sample index' : 'time';
 const coordinates=entries.map(coordinate);
 const minX=Math.min(...coordinates),maxX=Math.max(...coordinates);
 const minY=Math.min(...entries.map(x=>x.value)),maxY=Math.max(...entries.map(x=>x.value));
 const pts=instrumentPlotSamples(entries);
 const points=pts.map(r=>String(50+instrumentAxisFraction(coordinate(r),minX,maxX)*690)+','+String(229-instrumentAxisFraction(r.value,minY,maxY)*195)).join(' ');
 return <figure className="rounded-xl bg-slate-950 p-3"><svg viewBox="0 0 790 265" className="w-full" role="img" aria-label={'Imported series '+seriesLabel+', '+axisLabel+' '+formatInstrumentNumber(minX)+' to '+formatInstrumentNumber(maxX)+', values '+formatInstrumentNumber(minY)+' to '+formatInstrumentNumber(maxY)}>
  <line x1="50" x2="740" y1="230" y2="230" stroke="#94a3b8"/><line x1="50" x2="50" y1="25" y2="230" stroke="#94a3b8"/>
  {minX===maxX && minY===maxY ? <circle cx="50" cy="229" r="4" fill="#4ade80"/> :
   <polyline points={points} fill="none" stroke="#4ade80" strokeWidth="2"/>}
  <text x="50" y="255" fontSize="12" fill="#cbd5e1">{formatInstrumentNumber(minX)}</text><text x="740" y="255" textAnchor="end" fontSize="12" fill="#cbd5e1">{formatInstrumentNumber(maxX)} {axisLabel}</text>
  <text x="50" y="18" fontSize="12" fill="#cbd5e1">Value range {formatInstrumentNumber(minY)} to {formatInstrumentNumber(maxY)}</text>
 </svg><figcaption className="mt-2 break-all text-xs text-slate-300">
  {missing > 0 && <span className="mb-1 block text-amber-200">
   {missing === entries.length ? 'No timestamps supplied.' : `${missing} of ${entries.length} timestamps missing.`} The horizontal axis shows sample order across all accepted readings, starting at zero. Gaps between samples do not indicate elapsed time.
  </span>}
  {seriesLabel} · source UNKNOWN · not authenticated hardware telemetry.{pts.length < entries.length && <> Showing {pts.length} of {entries.length} readings, including endpoints and local minima and maxima. Statistics use all readings in this series.</>}</figcaption></figure>;
}
export default function ScientificCockpit({accessToken, activeTab, embedded=false, onTabChange}:{
 accessToken:string; activeTab?:CockpitTab; embedded?:boolean; onTabChange?:(tab:CockpitTab)=>void;
}){
 const [tab,setTab]=useState<Tab>(activeTab || 'structure');
 useEffect(()=>{if(activeTab)setTab(activeTab);},[activeTab]);
 const structureVisible=tab==='structure'&&(!embedded||activeTab==='structure');
 const [openedStructure,setOpenedStructure]=useState(structureVisible);
 useEffect(()=>{
  if(structureVisible)setOpenedStructure(true);
 },[structureVisible]);
 const [shared,setShared]=useState<SharedLabSettings|null>(null);
 const [shareError,setShareError]=useState('');
 useEffect(()=>{
  function apply(value:SharedLabSettings|null){
   if(value){
    const target = value.tool === 'rho' ? 'rhodopsin' : 'optics';
    setShared(value);
    setTab(target);
    onTabChange?.(target);
    setShareError('');
   }
   else if(window.location.hash.startsWith('#lab='))setShareError('This settings link is invalid or unsupported. Your current settings have not been changed.');
  }
  let value;try{value=takeLabSettings(sessionStorage,window.location.hash);}catch{value=parseLabSettings(window.location.hash);}
  if(value){apply(value);if(!window.location.hash)window.history.replaceState(null,'',window.location.pathname+window.location.search+labSettingsHash(value));}
  else apply(null);
  const onHash=()=>apply(parseLabSettings(window.location.hash));
  window.addEventListener('hashchange',onHash);
  return()=>window.removeEventListener('hashchange',onHash);
 },[onTabChange]);
 const sessionRevision=useRef(0);
 const [ledgerRevision,setLedgerRevision]=useState(0);
 const [formula,setFormula]=useState('C20H28O'),[charge,setCharge]=useState(1),[lastSpectrum,setSpectrum]=useState<MassSpectrum|null>(null),[massError,setMassError]=useState('');
 const importRevision=useRef(0);
 const instrumentInput=useRef<HTMLInputElement>(null);
 const exportRevision=useRef(0);
 const [exportError,setExportError]=useState('');
 useEffect(()=>()=>{exportRevision.current++;},[]);
 function invalidateExport(){
  exportRevision.current++;
  setNotebookFile(null);
  setExportError('');
 }
 const [instrument,setInstrument]=useState<InstrumentImport|null>(null),[filename,setFilename]=useState(''),[fileHash,setFileHash]=useState(''),[seriesIndex,setSeriesIndex]=useState(0),[instrumentError,setInstrumentError]=useState('');
 const [{events,omitted},setNotebook]=useState<{events:Event[];omitted:number}>({events:[],omitted:0});
 const omissionNotice=omitted ? 'Earlier entries omitted: '+omitted+'.' : '';
 const [note,setNote]=useState(''),[notebookFile,setNotebookFile]=useState<{hash:string;json:string}|null>(null);
 const series=useMemo(()=>instrument ? instrumentSeries(instrument.readings) : [],[instrument]);
 const selected=series[seriesIndex];
 const stats=useMemo(()=>selected?instrumentStatistics(selected):null,[selected]);
 function record(kind:string,state:Event['state'],summary:string,payload:unknown){
  // Workbench callbacks capture the session in which the run started.
  if(ledgerRevision!==sessionRevision.current)return;
  const entry={id:crypto.randomUUID(),kind,state,summary,payload,time:new Date().toISOString()};
  setNotebook(previous=>({
   events:[...previous.events,entry].slice(-notebookLimit),
   omitted:previous.omitted+(previous.events.length===notebookLimit ? 1 : 0),
  }));
  invalidateExport();
 }
 // Keep the previous calculation available only when its inputs match the editor.
 const spectrum=lastSpectrum?.formula===formula.trim() && lastSpectrum.charge===charge ? lastSpectrum : null;
 function updateFormula(value:string){
  setFormula(value);
  setMassError('');
 }
 function massRun(event:FormEvent){
  event.preventDefault();setMassError('');
  try{
   const result=calculateIsotopeEnvelope(formula.trim(),charge);
   setSpectrum(result);record('Isotope envelope','SIMULATED',result.formula+' · charge +'+charge+' · '+result.peaks.length+' clusters',result);
  }catch(error){setMassError(error instanceof Error?error.message:'Calculation failed.');}
 }
 function clearSession(){
  // A file still being read or hashed belongs to the previous notebook.
  importRevision.current++;
  setNotebook({events:[],omitted:0});
  invalidateExport();
  sessionRevision.current++;
  setLedgerRevision(sessionRevision.current);
 }
 function removeInstrument(){
  importRevision.current++;
  setInstrument(null);
  setFilename('');
  setFileHash('');
  setSeriesIndex(0);
  setInstrumentError('');
  instrumentInput.current?.focus();
 }
 async function importFile(file?:File){
  if(!file)return;
  const revision=++importRevision.current;
  // Replace the current dataset only after the new file has parsed and been hashed.
  setInstrumentError('');
  try{
   if(file.size>2000000)throw new Error('Maximum supported file size is 2 MB.');
   const bytes=await file.arrayBuffer();
   if(revision!==importRevision.current)return;
   const parsed=parseInstrumentBytes(bytes,file.name);
   const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
   if(revision!==importRevision.current)return;
   record('Instrument import','UNKNOWN',file.name+' · '+parsed.readings.length+' readings · '+parsed.rejected+' rejected',{filename:file.name,sha256:hash,format:parsed.format,channels:parsed.channels,units:parsed.units,count:parsed.readings.length});
   setInstrument(parsed);setFilename(file.name);setFileHash(hash);setSeriesIndex(0);
  }catch(error){if(revision===importRevision.current)setInstrumentError(error instanceof Error?error.message:'Import failed.');}
 }
 async function notebookExport(){
  invalidateExport();
  const revision=exportRevision.current;
  try {
   const payload={format:'gic-scientific-cockpit-notebook-v1',created:new Date().toISOString(),source_notice:'SHA-256 does not prove the origin of imported data. Not an Ed25519-signed .vlab bundle.'+(omissionNotice ? ' '+omissionNotice : ''),events};
   const hash=await sha256(JSON.stringify(payload));
   if(revision!==exportRevision.current)return;
   const json=JSON.stringify({payload,sha256:hash},null,2);
   download('gic-virtual-lab-notebook.json',json);
   setNotebookFile({hash,json});
  } catch {
   if(revision===exportRevision.current)setExportError('Could not export the notebook. Check browser download permissions and try again.');
  }
 }
 return <section className="ph-no-capture min-w-0 space-y-5 text-slate-950" data-ph-mask="true" data-ph-no-capture="true">
  {shareError&&<p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">{shareError}</p>}
  {!embedded && <header className="rounded-2xl border border-slate-700 bg-slate-950 p-5 text-slate-100 sm:p-6">
   <div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-wider text-sky-300">Global Intent Company · Virtual Lab</p><h2 className="mt-2 text-2xl font-semibold tracking-tight">Multi-scale biological &amp; instrument cockpit</h2><p className="mt-2 max-w-3xl text-sm leading-6 text-slate-300">Explore structure, review model assumptions, approve simulations, inspect instrument files, and follow the evidence trail.</p></div><span className="rounded-full border border-sky-700 bg-sky-950 px-3 py-2 text-xs font-semibold text-sky-200">Research beta · human review required</span></div>
   <div className="mt-5 grid gap-2 sm:grid-cols-3"><div className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-xs"><Activity size={18} className="mb-2 text-sky-300"/><strong>SIMULATED</strong><p className="mt-1 text-slate-300">RK4, synthetic optics and isotope calculations</p></div><div className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-xs"><Atom size={18} className="mb-2 text-indigo-300"/><strong>REFERENCE</strong><p className="mt-1 text-slate-300">RCSB experimental protein coordinates</p></div><div className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-xs"><ShieldCheck size={18} className="mb-2 text-amber-300"/><strong>UNKNOWN</strong><p className="mt-1 text-slate-300">Imported files require source verification</p></div></div>
   <details className="mt-4 rounded-xl border border-slate-700 p-3 text-sm"><summary className="cursor-pointer font-semibold text-sky-200">Take a quick lab tour</summary><ol className="mt-3 list-decimal space-y-2 pl-5 text-slate-300"><li>Navigate tissue and cell schematics, then inspect real reference protein coordinates.</li><li>Choose assumed RHO kinetics or the original gene-expression experiment. Review settings and approve before running.</li><li>Generate synthetic optical frames, calculate isotope envelopes, or inspect your own CSV/JSONL files locally.</li><li>Use the reference workbench for bounded Gemini proposals. A proposal does not approve execution.</li><li>Open the evidence notebook to export your session, verify hashes, and test tamper detection.</li></ol></details>
  </header>}
  {!embedded && <nav aria-label="Lab workspaces" className="flex gap-2 overflow-x-auto rounded-xl border border-slate-200 bg-white p-2" role="tablist">
   {tabs.map(t=><button key={t.id} type="button" role="tab" id={'lab-tab-'+t.id} aria-controls={'lab-panel-'+t.id} aria-selected={tab===t.id} tabIndex={tab===t.id?0:-1} onKeyDown={e=>{const index=tabs.findIndex(item=>item.id===t.id);const next=e.key==='ArrowRight'?(index+1)%tabs.length:e.key==='ArrowLeft'?(index+tabs.length-1)%tabs.length:e.key==='Home'?0:e.key==='End'?tabs.length-1:-1;if(next>=0){e.preventDefault();setTab(tabs[next].id);document.getElementById('lab-tab-'+tabs[next].id)?.focus();}}} onClick={()=>setTab(t.id)} className={'min-w-36 shrink-0 rounded-lg px-3 py-3 text-left focus-visible:outline-2 focus-visible:outline-blue-700 '+(tab===t.id?'bg-blue-700 text-white':'bg-slate-50 hover:bg-slate-100')}><strong className="block text-xs">{t.label}</strong><span className="mt-1 block text-[11px] opacity-75">{t.subtitle}</span></button>)}
  </nav>}
    <div role="status" aria-atomic="true">
     {events.length===notebookLimit && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      Notebook full. Export now to keep the oldest entry before adding another. Notebook and ledger exports include only the latest {notebookLimit} entries. {omissionNotice && <>{omissionNotice} Only the notebook JSON records this count.</>}
     </p>}
    </div>
  <div role="tabpanel" aria-label={embedded ? tabs.find(item=>item.id===tab)?.label : undefined} id={'lab-panel-'+tab} aria-labelledby={embedded ? undefined : 'lab-tab-'+tab} className="min-w-0">
   <div hidden={tab!=='simulation'}><VirtualLabWorkbench accessToken={accessToken} onEvidence={e=>record('RK4 experiment','SIMULATED',e.protocol.parameter+' · '+e.runs+' trajectories · '+e.sha256.slice(0,12)+'…',e)}/></div>
   {(structureVisible||openedStructure) && <div hidden={!structureVisible}><MultiScaleWorld accessToken={accessToken} onFormula={value=>{updateFormula(value);setTab('mass');onTabChange?.('mass');}}/></div>}
   <div hidden={tab!=='rhodopsin'}><RhodopsinWorkbench key={shared?.tool==='rho'?JSON.stringify(shared.settings):'default-rho'} initialSettings={shared?.tool==='rho'?shared.settings:undefined} accessToken={accessToken} onEvidence={value=>record('RHO model','SIMULATED','Approved four-state RK4 simulation',value)}/></div>
   <div hidden={tab!=='optics'}><OpticalSandbox key={shared?.tool==='optics'?JSON.stringify(shared.settings):'default-optics'} initialSettings={shared?.tool==='optics'?shared.settings:undefined} onEvidence={value=>record('Optical sandbox','SIMULATED','Generated a synthetic optical frame',value)}/></div>
   {tab==='mass'&&<section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
    <h3 className="flex items-center gap-2 text-lg font-semibold"><FlaskConical size={20}/> Isotope-envelope calculator</h3>
    <p className="text-sm text-slate-600">Convolve actual isotope masses and approximate natural abundances. This calculates a molecular precursor envelope from a known formula; it cannot identify a compound in a sample.</p>
    <form onSubmit={massRun} className="grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end"><label className="text-sm font-medium">CHNO formula<input required maxLength={80} value={formula} onChange={e=>updateFormula(e.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 p-3 font-mono"/></label><label className="text-sm font-medium">Positive charge<select value={charge} onChange={e=>{setCharge(Number(e.target.value));setMassError('');}} className="mt-1 block w-full rounded-lg border border-slate-300 p-3">{[1,2,3,4,5].map(v=><option key={v} value={v}>+{v}</option>)}</select></label><button className="rounded-lg bg-blue-700 px-5 py-3 text-sm font-semibold text-white" type="submit">Calculate</button></form>
    <div className="flex flex-wrap gap-2">{[['Retinal','C20H28O'],['Caffeine','C8H10N4O2'],['Glucose','C6H12O6']].map(([label,chemical])=><button key={chemical} type="button" onClick={()=>updateFormula(chemical)} className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800">{label} · {chemical}</button>)}</div>
    {massError&&<p role="alert" className="text-sm text-red-700">{massError}</p>}
    {spectrum&&<><div className="grid gap-3 sm:grid-cols-3">{[['Monoisotopic m/z',spectrum.monoisotopic_mz.toFixed(6)],['Peak clusters',String(spectrum.peaks.length)],['Probability retained',(100*spectrum.displayed_probability).toFixed(3)+'%']].map(([label,value])=><div key={label} className="rounded-xl bg-slate-50 p-4"><p className="text-xs text-slate-500">{label}</p><p className="mt-2 font-mono text-lg font-semibold">{value}</p></div>)}</div><IsotopePlot spectrum={spectrum}/><div className="max-h-64 overflow-auto rounded-xl border border-slate-200"><table className="w-full text-left text-xs"><thead><tr className="bg-slate-100"><th className="p-2">Nominal shift</th><th className="p-2">m/z</th><th className="p-2">Intensity</th><th className="p-2">Probability</th></tr></thead><tbody>{spectrum.peaks.map(p=><tr key={p.nominal_shift} className="border-t border-slate-100"><td className="p-2">{p.nominal_shift}</td><td className="p-2 font-mono">{p.mz.toFixed(6)}</td><td className="p-2">{p.relative_intensity.toFixed(3)}%</td><td className="p-2">{p.probability.toExponential(3)}</td></tr>)}</tbody></table></div><button type="button" onClick={()=>download('isotope-envelope-'+spectrum.formula+'.json',JSON.stringify(spectrum,null,2))} className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold"><Download size={16}/> Export spectrum</button><p className="text-xs leading-5 text-slate-600">{spectrum.limitations}</p></>}
   </section>}
   {tab==='instrument'&&<section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
    <h3 className="flex items-center gap-2 text-lg font-semibold"><Microscope size={20}/> Instrument data inspector</h3><p className="text-sm text-slate-600">Load UTF-8 CSV or JSONL locally. Recognized columns include value, reading, intensity or voltage, with optional time/channel/unit. The original file stays here. You can choose to save parsed readings in the notebook.</p>
    <label className="block rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 p-5 text-sm font-semibold">Select numeric dataset, up to 2 MB<input ref={instrumentInput} type="file" accept=".csv,.jsonl,text/csv,application/x-ndjson" className="mt-3 block w-full text-xs" onChange={e=>{
      const file=e.currentTarget.files?.[0];
      e.currentTarget.value='';
      void importFile(file);
     }}/></label>
    {instrumentError&&<p role="alert" className="text-sm text-red-700">{instrumentError}{instrument && ' Previous dataset still shown.'}</p>}
    {instrument&&<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
     <button type="button" onClick={removeInstrument} className="min-h-11 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold">Remove dataset from inspector</button>
     <p className="text-sm text-slate-600">Notebook entries are kept.</p>
    </div>}
    {instrument&&<><p className="text-sm"><strong>{filename}</strong> · {instrument.readings.length} parsed readings · {instrument.rejected} rejected · {instrument.format}</p>
     {instrument.rejected > 0 && <details key={fileHash} className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      <summary className="cursor-pointer font-semibold">Why were records rejected?</summary>
      <p className="mt-2">Count data records from 1, skipping blank lines{instrument.format === 'CSV' ? ' and the header. A quoted field can span several lines' : ''}.</p>
      <ul className="mt-2 space-y-1">
       {instrument.rejectionExamples.map(({record, reason}) => <li key={record}>Record {record} — {reason}</li>)}
      </ul>
      {instrument.rejected > instrument.rejectionExamples.length && <p className="mt-2">Showing the first {instrument.rejectionExamples.length} of {instrument.rejected} rejected records.</p>}
     </details>}
     <p className="break-all rounded-lg bg-slate-50 p-3 font-mono text-xs">SHA-256: {fileHash}</p><p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900"><strong>UNKNOWN provenance:</strong> Fingerprints only verify identical file bytes. This is not verified physical measurement or a live Sensor Node connection.</p>
     <label className="block text-sm font-semibold">Inspect channel and unit<select value={seriesIndex} onChange={e=>setSeriesIndex(Number(e.target.value))} className="mt-2 block w-full max-w-full rounded-lg border border-slate-300 p-3">{series.map(([first],index)=><option key={index} value={index}>{instrumentSeriesLabel(first)}</option>)}</select></label>
     {stats&&<dl aria-label="Series statistics" className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {Object.entries(stats).map(([key,val])=>(
       <div key={key} className="min-w-0 rounded-lg bg-slate-50 p-3">
        <dt className="break-words text-xs text-slate-500">{key.replaceAll('_',' ')}</dt>
        <dd className="mt-1 break-all font-mono font-semibold">{formatInstrumentNumber(val)}</dd>
       </div>
      ))}
     </dl>}
     {selected && <ImportedSignal entries={selected}/>}<p className="text-xs text-slate-600">Readings are grouped by channel and unit. No unit conversion is applied.</p></>}
   </section>}
   <section hidden={tab!=='notebook'} className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
    <h3 className="flex items-center gap-2 text-lg font-semibold"><Database size={20}/> Research notebook</h3><p className="text-sm text-slate-600">A session-level record of simulated runs, locally inspected imports and researcher notes. Exports are hashed but not signed .vlab evidence bundles.</p>
    <div className="flex flex-wrap gap-2"><button disabled={!events.length} onClick={()=>void notebookExport()} type="button" className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"><Download size={16}/> Export with SHA-256</button><button type="button" onClick={clearSession} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold">Clear session</button></div>
    {exportError&&<p role="alert" className="text-sm text-red-700">{exportError}</p>}
    {notebookFile&&<div className="space-y-2">
     <p role="status" className="break-all font-mono text-xs">Export SHA-256: {notebookFile.hash}</p>
     <details>
      <summary className="cursor-pointer text-sm">If the download didn’t start, copy the notebook JSON</summary>
      <label className="block text-sm">Notebook JSON<textarea readOnly rows={5} value={notebookFile.json} className="mt-2 w-full rounded-lg border border-slate-300 p-2 font-mono text-xs"/></label>
     </details>
    </div>}
    <form onSubmit={e=>{e.preventDefault();if(note.trim()){record('Research note','INFERRED',note.trim().slice(0,200),{text:note.trim()});setNote('');}}} className="space-y-2"><label className="block text-sm font-semibold">Research note<textarea rows={3} maxLength={3000} value={note} onChange={e=>setNote(e.target.value)} className="mt-2 block w-full rounded-lg border border-slate-300 p-3"/></label><button disabled={!note.trim()} className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-800 disabled:opacity-50" type="submit">Add note</button></form>
    {accessToken && tab==='notebook' && <NotebookArchive key={`archive-${ledgerRevision}`} entries={events} omitted={omitted} token={accessToken} instrument={instrument} fileHash={fileHash}/>}
    {events.length===0?<p className="rounded-lg bg-slate-50 p-5 text-sm">No notebook entries yet. Run a simulation, calculate an isotope spectrum, or import data.</p>:<ol className="space-y-3">{events.slice().reverse().map(e=><li key={e.id} className="rounded-xl border border-slate-200 p-4"><div className="flex flex-wrap gap-3 text-xs"><strong className="text-blue-800">{e.kind}</strong><span className="text-amber-800">{e.state}</span><time className="text-slate-500">{e.time}</time></div><p className="mt-2 break-words text-sm">{e.summary}</p></li>)}</ol>}
    <EvidenceLedgerPanel key={ledgerRevision} entries={events}/>
   </section>
  </div>
  {!embedded && <footer className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-4 text-xs leading-5 text-slate-600"><ShieldCheck size={16}/> Research status is explicit: simulated output is not measured evidence; imported data is unverified. <Sparkles size={16}/> Gemini operates only through existing authenticated, bounded approval-gated tools.</footer>}
 </section>;
}
