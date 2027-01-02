'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { INTENT_CHECKPOINTS, type IntentCheckpoint } from '@/lib/intent-models';
import { takeEntryPrompt } from '@/lib/product-onboarding';
import { trackConversion } from '@/lib/conversion-events';
import { readMiniAnswer } from '@/lib/intent-mini-stream';
import InferenceExamples from './InferenceExamples';

// A prompt or response can itself contain Markdown, including closing fences.
function literalBlock(text: string) {
  let width = 3;
  for (const match of text.matchAll(/`+/g)) {
    width = Math.max(width, match[0].length + 1);
  }
  const fence = '`'.repeat(width);
  return `${fence}\n${text}\n${fence}`;
}

export default function IntentMiniChat({ checkpoint }: { checkpoint: IntentCheckpoint }) {
  const [prompt, setPrompt] = useState('');
  const [temperature, setTemperature] = useState(0.45);
  const [topK, setTopK] = useState(25);
  const [maxTokens, setMaxTokens] = useState(96);
  const [answer, setAnswer] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [runSettings, setRunSettings] = useState({ temperature: 0.45, topK: 25, maxTokens: 96 });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('Ready');
  const [error, setError] = useState('');
  const [exportStatus, setExportStatus] = useState('');
  const exportRevision = useRef(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    try { const draft = takeEntryPrompt(sessionStorage, checkpoint); if (draft) setPrompt(current => current || draft); }
    catch { /* Storage restrictions must not block inference. */ }
  }, [checkpoint]);
  useEffect(() => () => { active.current?.abort(); }, []);

  async function generate(event: FormEvent) {
    event.preventDefault();
    const message = prompt.trim();
    if (active.current || !message) return;
    const controller = new AbortController();
    active.current = controller;
    exportRevision.current++;
    setBusy(true); setError(''); setAnswer(''); setSubmitted(message); setExportStatus(''); setRunSettings({ temperature, topK, maxTokens }); setStatus('Connecting…');
    try {
      const response = await fetch('/api/intent/mini', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, checkpoint, temperature, topK, maxTokens }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error || 'Inference could not start. Please try again.');
      }
      if (!response.body) throw new Error('Streaming is unavailable.');
      const finalAnswer = await readMiniAnswer(response.body, event => {
        if ('text' in event) { setAnswer(event.text); setStatus('Streaming…'); }
        else setStatus('Waiting for a GPU…');
      });
      controller.signal.throwIfAborted();
      setAnswer(finalAnswer);
      setStatus('Complete');
      trackConversion('gic_run_completed', { tool: checkpoint });
    } catch (cause) {
      if (controller.signal.aborted) setStatus('Stream stopped');
      else { setError(cause instanceof Error ? cause.message : 'Inference failed.'); setStatus('Unable to complete'); }
    } finally { active.current = null; setBusy(false); }
  }

  function resultMarkdown() {
    return `# GIC INTENT ${INTENT_CHECKPOINTS[checkpoint].label}\n\nExperimental model output; independently verify claims.\n\n## Prompt\n\n${literalBlock(submitted)}\n\n## Output\n\n${literalBlock(answer)}\n\nTemperature: ${runSettings.temperature}; top-K: ${runSettings.topK}; max new tokens: ${runSettings.maxTokens}.\n\nGenerated via Global Intent Company · https://www.globalintentcompany.space/intent/mini?checkpoint=${checkpoint}`;
  }

  async function copyMarkdown() {
    const revision = ++exportRevision.current;
    try {
      await navigator.clipboard.writeText(resultMarkdown());
      if (revision === exportRevision.current) setExportStatus('Markdown copied.');
      trackConversion('gic_result_exported', { tool: checkpoint, format: 'markdown' });
    } catch {
      if (revision === exportRevision.current) {
        setExportStatus('Clipboard unavailable. Download the Markdown file instead.');
      }
    }
  }

  function downloadMarkdown() {
    exportRevision.current++;
    try {
      const file = new Blob([resultMarkdown()], { type: 'text/markdown;charset=utf-8' });
      const link = document.createElement('a');
      const url = URL.createObjectURL(file);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      link.href = url;
      link.download = `gic-intent-${checkpoint}.md`;
      link.click();
      setExportStatus('Markdown download started.');
    } catch { setExportStatus('Markdown download could not start. You can still copy the result.'); }
  }

  function clearOutput() {
    exportRevision.current++;
    setAnswer('');
    setSubmitted('');
    setError('');
    setExportStatus('');
    setStatus('Ready');
  }
  return <div className="ph-no-capture p-4 sm:p-6" data-ph-mask="true" data-ph-no-capture="true">
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="font-semibold">{INTENT_CHECKPOINTS[checkpoint].label} · Streaming inference</p>
      <p role="status" className="text-slate-600">{status}</p>
    </div>
    <p className="mt-2 text-xs leading-5 text-slate-600">Each prompt is an independent generation. Up to 8 requests per hour; shared Hugging Face GPU availability applies.</p>
    <form onSubmit={generate} className="mt-5 space-y-4">
      <fieldset disabled={busy} className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <legend className="sr-only">Generation settings</legend>
        <label className="text-sm font-medium">Temperature
          <input className="mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2" type="number" min="0" max="10" step="0.05" required value={temperature} onChange={e => setTemperature(e.target.valueAsNumber)} />
        </label>
        <label className="text-sm font-medium">Top-K
          <input className="mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2" type="number" min="1" max="100" required value={topK} onChange={e => setTopK(e.target.valueAsNumber)} />
        </label>
        <label className="text-sm font-medium">Maximum new tokens
          <input className="mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2" type="number" min="1" max="128" required value={maxTokens} onChange={e => setMaxTokens(e.target.valueAsNumber)} />
        </label>
      </fieldset>
      <label className="block text-sm font-medium" htmlFor="mini-prompt">Your prompt</label>
      <textarea id="mini-prompt" required maxLength={8000} rows={4} value={prompt} disabled={busy} onChange={e => setPrompt(e.target.value)} placeholder="Ask the model a question…" className="block w-full rounded-xl border border-slate-300 bg-white p-3 text-sm disabled:opacity-70" />
      <div className="flex flex-wrap gap-3">
        <button type="submit" disabled={busy || !prompt.trim()} className="min-h-11 rounded-lg bg-blue-800 px-5 text-sm font-semibold text-white hover:bg-blue-900 disabled:opacity-50">Generate</button>
        {busy ? <button type="button" onClick={() => active.current?.abort()} className="min-h-11 rounded-lg border border-slate-400 px-5 text-sm font-semibold">Stop stream</button> : <button type="button" onClick={clearOutput} className="min-h-11 rounded-lg border border-slate-300 px-5 text-sm">Clear output</button>}
      </div>
    </form>
    {error ? <p role="alert" className="mt-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900">{error}</p> : null}
    {submitted ? <section aria-label="Model response" aria-busy={busy} className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-4">
      <p className="whitespace-pre-wrap break-words text-sm font-medium">{submitted}</p>
      <p className="mt-4 whitespace-pre-wrap break-words text-sm leading-7">{answer || (busy ? 'Waiting for the model…' : 'No text returned.')}</p>
      {!busy && status === 'Complete' ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" onClick={() => void copyMarkdown()} className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold">Copy result as Markdown</button>
          <button type="button" onClick={downloadMarkdown} className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold">Download result as Markdown</button>
        </div>
      ) : null}
      <p role="status" className="mt-2 text-xs text-slate-600">{exportStatus}</p>
    </section> : null}
    <p className="mt-4 text-xs leading-5 text-slate-500">Stopping closes your stream. A GPU task already running may still finish on Hugging Face.</p>
    <InferenceExamples checkpoint={checkpoint} message={prompt} temperature={temperature} topK={topK} maxTokens={maxTokens}/>
  </div>;
}
