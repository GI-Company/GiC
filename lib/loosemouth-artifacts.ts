import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';

export type ArtifactKind = 'report' | 'applet';
export type AppletFile = { path: string; content: string };
export type LooseMouthArtifact = {
  id: string; user_id: string; conversation_id: string | null; kind: ArtifactKind;
  title: string; prompt: string; content: Record<string, unknown>; version: number;
  created_at: string; updated_at: string;
};

function headers(token: string, extra: Record<string,string> = {}) {
  return { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}`, ...extra };
}
async function checked<T>(response: Response): Promise<T> {
  if (!response.ok) { const body = await response.text(); throw new Error(body || `Artifact request failed (${response.status}).`); }
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  return await response.json() as T;
}
function isSavedBuild(value: unknown, userId: string): value is LooseMouthArtifact {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<LooseMouthArtifact>;
  return row.user_id === userId && typeof row.id === 'string' && row.id.length > 0
    && (row.conversation_id === null || typeof row.conversation_id === 'string')
    && (row.kind === 'report' || row.kind === 'applet')
    && typeof row.title === 'string' && row.title.length > 0 && typeof row.prompt === 'string'
    && !!row.content && typeof row.content === 'object' && !Array.isArray(row.content)
    && typeof row.version === 'number' && Number.isInteger(row.version) && row.version > 0
    && typeof row.created_at === 'string' && typeof row.updated_at === 'string';
}

export async function listArtifacts(token: string, userId: string) {
  const url = new URL('/rest/v1/loosemouth_artifacts', SUPABASE_URL);
  url.searchParams.set('select','id,user_id,conversation_id,kind,title,prompt,content,version,created_at,updated_at');
  url.searchParams.set('user_id',`eq.${userId}`); url.searchParams.set('order','updated_at.desc'); url.searchParams.set('limit','50');
  const response = await fetch(url, { headers: headers(token), cache: 'no-store' });
  if (!response.ok) throw new Error('Saved builds unavailable.');
  const rows: unknown = await response.json();
  if (!Array.isArray(rows) || !rows.every(row => isSavedBuild(row, userId))) {
    throw new Error('Invalid saved builds response.');
  }
  return rows;
}
type Draft = Pick<LooseMouthArtifact, 'title' | 'prompt' | 'content'>;
type ExpectedSave = Draft & Pick<LooseMouthArtifact, 'user_id' | 'kind' | 'version' | 'conversation_id'> & { id?: string };

// Postgres jsonb can reorder object keys. File array order still matters.
function comparableContent(content: Draft['content']) {
  return JSON.stringify(content, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  );
}

async function confirmSave(response: Response, expected: ExpectedSave): Promise<LooseMouthArtifact> {
  if (!response.ok) throw new Error('Save request rejected.');
  const rows: unknown = await response.json();
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!isSavedBuild(row, expected.user_id)
    || (expected.id !== undefined && row.id !== expected.id)
    || row.kind !== expected.kind || row.version !== expected.version
    || row.conversation_id !== expected.conversation_id
    || row.title !== expected.title || row.prompt !== expected.prompt
    || comparableContent(row.content) !== comparableContent(expected.content)) {
    throw new Error('Save could not be confirmed.');
  }
  // Keep the submitted key order for the editor's unsaved-change comparison.
  return { ...row, content: expected.content };
}

export async function createArtifact(token: string, userId: string, value: Draft & { conversation_id?: string | null; kind: ArtifactKind }) {
  const url = new URL('/rest/v1/loosemouth_artifacts', SUPABASE_URL);
  const body = { ...value, user_id: userId, conversation_id: value.conversation_id ?? null };
  const response = await fetch(url, {
    method: 'POST',
    headers: headers(token, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify(body),
  });
  return confirmSave(response, { ...body, version: 1 });
}

export async function updateArtifact(token: string, userId: string, active: LooseMouthArtifact, draft: Draft) {
  const url = new URL('/rest/v1/loosemouth_artifacts', SUPABASE_URL);
  url.searchParams.set('id', `eq.${active.id}`);
  url.searchParams.set('user_id', `eq.${userId}`);
  // A newer save in another window must not be overwritten by a stale draft.
  url.searchParams.set('version', `eq.${active.version}`);
  const body = { ...draft, version: active.version + 1, updated_at: new Date().toISOString() };
  const response = await fetch(url, {
    method: 'PATCH',
    headers: headers(token, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify(body),
  });
  return confirmSave(response, {
    ...body, id: active.id, user_id: userId, kind: active.kind, conversation_id: active.conversation_id,
  });
}

export async function deleteArtifact(token:string,userId:string,id:string) {
  const url=new URL('/rest/v1/loosemouth_artifacts',SUPABASE_URL); url.searchParams.set('id',`eq.${id}`); url.searchParams.set('user_id',`eq.${userId}`);
  await checked<void>(await fetch(url,{method:'DELETE',headers:headers(token,{Prefer:'return=minimal'})}));
}
