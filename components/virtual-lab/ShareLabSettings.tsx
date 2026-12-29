'use client';
import { useRef, useState } from 'react';
import { labSettingsHash, type SharedLabSettings } from '@/lib/lab-sharing';
import { trackConversion } from '@/lib/conversion-events';
export default function ShareLabSettings({ value }: { value: SharedLabSettings }) {
  const [result, setResult] = useState<{ hash: string; notice: string; manualLink?: string } | null>(null);
  const latestCopy = useRef(0);
  let hash = '';
  try { hash = labSettingsHash(value); } catch { /* Invalid settings cannot be shared. */ }
  const current = result?.hash === hash ? result : null;

  async function copy() {
    const attempt = ++latestCopy.current;
    if (!hash) {
      setResult({ hash, notice: 'Could not create the link. Check the settings.' });
      return;
    }
    setResult(null);
    const link = new URL('/virtual-lab/demo', window.location.origin);
    link.hash = hash;
    const url = link.toString();
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      if (attempt === latestCopy.current) {
        setResult({ hash, manualLink: url, notice: 'Clipboard access is unavailable. Copy the settings link below.' });
      }
      return;
    }
    if (attempt !== latestCopy.current) return;
    setResult({ hash, notice: 'Settings link copied. Recipients need Paid / Enhanced access and must run it themselves.' });
    trackConversion('gic_settings_shared', { tool: value.tool });
  }

  return <div className="text-xs leading-5">
    <button type="button" onClick={() => void copy()} className="min-h-10 rounded-lg border border-slate-500 px-3 py-2 font-semibold">Copy settings link</button>
    <p role="status" className="mt-2">{current?.notice}</p>
    {current?.manualLink && <label className="mt-2 block font-semibold">Copy settings link manually
      <input type="url" value={current.manualLink} readOnly onFocus={event => event.currentTarget.select()}
        className="mt-1 block w-full rounded border border-slate-500 bg-white p-2 font-mono font-normal text-slate-950" />
    </label>}
    <p className="mt-1 opacity-75">Only numeric assumptions are shared. Results, files, credentials and approval are excluded.</p>
  </div>;
}
