import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './supabase-public';
import { contentHash } from './virtual-lab-ledger';
import type { Reading } from './virtual-lab-instruments';

export type NotebookEntry = {
  id: string; kind: string; state: 'SIMULATED' | 'UNKNOWN' | 'INFERRED';
  summary: string; time: string; payload: unknown;
};
export type Dataset = { sourceHash: string; readings: Reading[]; rejected: number; labelEncoding?: 'empty-for-missing' };

// Earlier imports saved placeholders indistinguishably from literal labels.
// Keep the original bytes and statistics available without inferring a match.
export function ambiguousLabels(dataset: Dataset, row: Reading) {
  return dataset.labelEncoding === undefined && (row.channel === 'default' || row.unit === 'unspecified');
}

export function comparableReadings(dataset: Dataset) {
  if (dataset.labelEncoding !== undefined) return dataset.readings;
  return dataset.readings.filter(row => !ambiguousLabels(dataset, row));
}

export type SnapshotMeta = { id: string; title: string; project: string; created_at: string; slot: number; sha256: string };
export type Snapshot = SnapshotMeta & { body: string; events: NotebookEntry[]; dataset?: Dataset; omitted?: number };
export const snapshotEntryLimit = 200;
const format = 'gic-notebook-snapshot-v1';
const columns = 'id,project,title,slot,created_at,sha256';
const limit = 2_000_000;
export const capacity = 40;
const invalid = 'This snapshot has an invalid or unsupported format.';

export function availableSlot(rows: SnapshotMeta[]) {
  const used = new Set(rows.map(row => row.slot));
  for (let i = 1; i <= capacity; i++) if (!used.has(i)) return i;
  throw new Error('All 40 slots are full. Download a snapshot and delete it to make space.');
}

export function matchesImport(events: NotebookEntry[], hash: string) {
  return /^[a-f0-9]{64}$/.test(hash) && events.some(e => e.kind === 'Instrument import'
    && e.state === 'UNKNOWN' && (e.payload as { sha256?: string } | null)?.sha256 === hash);
}

function bounded(value: unknown, depth = 0): boolean {
  return !value || typeof value !== "object" || (depth < 24 && Object.values(value).every(child => bounded(child,depth+1)));
}

function checkContents(data: { format: string; events: NotebookEntry[]; dataset?: Dataset; omitted?: number }) {
  if (data?.format !== format || !Array.isArray(data.events) || !data.events.length || data.events.length > snapshotEntryLimit
    || (data.omitted !== undefined && (!Number.isSafeInteger(data.omitted) || data.omitted < 0
      || data.events.length !== snapshotEntryLimit))
    || !data.events.every(e => typeof e?.id === 'string' && typeof e.kind === 'string'
      && typeof e.summary === 'string' && typeof e.time === 'string' && 'payload' in e && bounded(e.payload)
      && ['SIMULATED','UNKNOWN','INFERRED'].includes(e.state))) throw new Error(invalid);
  const d = data.dataset;
  if (d !== undefined && (!d || !matchesImport(data.events, d.sourceHash) || !Array.isArray(d.readings)
    || (d.labelEncoding !== undefined && d.labelEncoding !== 'empty-for-missing')
    || !d.readings.length || d.readings.length > 12000 || !Number.isInteger(d.rejected) || d.rejected < 0
    || !d.readings.every((r,i) => r?.index === i && (r.time === null || Number.isFinite(r.time)) && Number.isFinite(r.value)
      && typeof r.channel === 'string' && typeof r.unit === 'string'))) throw new Error(invalid);
}

export async function encodeSnapshot(project: string, title: string, events: NotebookEntry[], { dataset, omitted = 0 }: { dataset?: Dataset; omitted?: number } = {}) {
  if (!project.trim() || !title.trim() || project.trim().length > 80 || title.trim().length > 100)
    throw new Error('Enter a project name and a snapshot title.');
  // Preserve the exact v1 bytes for short notebooks. A full legacy copy has no known count.
  const data = { format, project: project.trim(), title: title.trim(), events, dataset,
    omitted: events.length === snapshotEntryLimit || omitted !== 0 ? omitted : undefined };
  checkContents(data);
  const body = JSON.stringify(data);
  if (new TextEncoder().encode(body).length > limit)
    throw new Error('Snapshot exceeds 2 MB. Omit the readings or save a smaller notebook.');
  return { project: data.project, title: data.title, body, sha256: await contentHash(body) };
}

export async function decodeSnapshot(row: SnapshotMeta & {body: string}): Promise<Snapshot> {
  if (!row || typeof row.body !== 'string' || new TextEncoder().encode(row.body).length > limit
    || await contentHash(row.body) !== row.sha256) throw new Error('Snapshot checksum mismatch. Cannot open this copy.');
  let data;
  try { data = JSON.parse(row.body); } catch { throw new Error(invalid); }
  checkContents(data);
  if (data.project !== row.project || data.title !== row.title) throw new Error(invalid);
  return { ...row, events: data.events, dataset: data.dataset, omitted: data.omitted };
}

// Keep arrays as one field. Expanding large time series into individual differences
// hides the settings that changed. Full payloads remain available in the export.
export function differences(a: unknown, b: unknown) {
  const result: {field:string; before:string; after:string}[] = [];
  const display = (x: unknown): string => x === undefined ? 'Absent' : Array.isArray(x)
    ? 'Array (' + x.length + ' items)' : (JSON.stringify(x) ?? 'Absent');
  const record = (x: unknown): x is Record<string,unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
  // Decoded snapshots contain bounded JSON. Object order is incidental, while
  // array order carries meaning for readings and experiment sequences.
  function equal(x: unknown, y: unknown): boolean {
    if (x === y) return true;
    if (Array.isArray(x) && Array.isArray(y)) {
      return x.length === y.length && x.every((value, index) => equal(value, y[index]));
    }
    if (!record(x) || !record(y)) return false;
    const keys = Object.keys(x);
    return keys.length === Object.keys(y).length
      && keys.every(key => Object.hasOwn(y, key) && equal(x[key], y[key]));
  }
  function visit(x: unknown, y: unknown, path: string, depth: number) {
    if (x === y || result.length >= 51) return;
    if (record(x) && record(y) && depth < 6) {
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (result.length >= 51) break;
        visit(Object.hasOwn(x,key) ? x[key] : undefined, Object.hasOwn(y,key) ? y[key] : undefined,
          path ? path + '.' + key : key, depth + 1);
      }
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      const shared = Math.min(x.length, y.length);
      let index = 0;
      while (index < shared && equal(x[index], y[index])) index++;
      if (index === shared && x.length === y.length) return;
      const describe = (values: unknown[]) => {
        const value = index < values.length ? JSON.stringify(values[index]) : 'Absent';
        return x.length === y.length ? value : value + ' (length ' + values.length + ')';
      };
      result.push({field: path + '[' + index + '] (first change)', before: describe(x), after: describe(y)});
      return;
    }
    if (!equal(x, y)) result.push({field: path || 'Value', before: display(x), after: display(y)});
  }
  visit(a,b,'',0);
  return result;
}

class SnapshotConflict extends Error {}

export function snapshotStore(token: string, signal: AbortSignal) {
  const request = async (method: 'GET'|'POST'|'DELETE', id?: string, input?: object) => {
    const url = new URL('/rest/v1/virtual_lab_snapshots', SUPABASE_URL);
    url.searchParams.set('select', id && method === 'GET' ? columns + ',body' : columns);
    if (id !== undefined) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error(invalid);
      url.searchParams.set('id', 'eq.' + id);
    } else if (method === 'GET') url.searchParams.set('order','created_at.desc');
    if (method === 'DELETE' && !id) throw new Error(invalid);
    signal.throwIfAborted();
    let response;
    try {
      response = await fetch(url, {
        method, cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: 'Bearer ' + token,
          'Content-Type':'application/json', Prefer:'return=representation' },
        body: input ? JSON.stringify(input) : undefined,
      });
    } catch { throw new Error('Connection interrupted. Refresh history to check the outcome.'); }
    if (response.status === 409) throw new SnapshotConflict('Another tab used that slot. Refresh history.');
    if (response.status === 401 || response.status === 403)
      throw new Error('Check your sign-in and subscription, then reopen Virtual Lab.');
    if (!response.ok) throw new Error('Storage unavailable. Refresh history before retrying.');
    const rows = await response.json();
    if (method === 'DELETE' && Array.isArray(rows) && !rows.length) return rows;
    if (!Array.isArray(rows) || (id !== undefined || method === 'POST') && rows.length !== 1
      || id !== undefined && rows[0]?.id !== id) throw new Error('Snapshot unavailable. Refresh history.');
    return rows;
  };
  return {
    list: async (): Promise<SnapshotMeta[]> => request('GET'),
    save: async (data: Awaited<ReturnType<typeof encodeSnapshot>>, slot: number): Promise<{
      snapshot: SnapshotMeta; existingHistory?: SnapshotMeta[];
    }> => {
      try {
        const [snapshot] = await request('POST', undefined, { ...data, slot });
        return { snapshot };
      } catch (error) {
        if (!(error instanceof SnapshotConflict)) throw error;
        const history: SnapshotMeta[] = await request('GET');
        const snapshot = history.find(row => row.project === data.project && row.title === data.title && row.sha256 === data.sha256);
        if (!snapshot) throw error;
        return { snapshot, existingHistory: history };
      }
    },
    open: async (id:string) => decodeSnapshot((await request('GET',id))[0]),
    remove: async (id:string) => (await request('DELETE',id)).length === 1,
  };
}
