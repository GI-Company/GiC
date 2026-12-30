import type { WorkbenchActivity } from './artifact-agent';
import type { ArtifactKind } from './loosemouth-artifacts';

const unconfirmed = 'Could not confirm the generation result. Your draft is unchanged. This request may have counted toward your Workbench limit. Resubmitting can use another generation.';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function complete(kind: ArtifactKind, artifact: unknown): artifact is Record<string, unknown> {
  if (!record(artifact) || typeof artifact.title !== 'string' || !artifact.title.trim()) return false;
  if (kind === 'report') return typeof artifact.markdown === 'string' && !!artifact.markdown.trim();

  // The route always returns all three files, including empty CSS and JS.
  const files = artifact.files;
  const paths = ['index.html', 'style.css', 'app.js'];
  return Array.isArray(files) && files.length === paths.length && paths.every(path =>
    files.some(file => record(file) && file.path === path && typeof file.content === 'string'
      && (path !== 'index.html' || !!file.content.trim())),
  );
}

function validActivity(item: unknown): item is WorkbenchActivity {
  return record(item) && typeof item.tool === 'string' && typeof item.summary === 'string'
    && (item.status === 'completed' || item.status === 'rejected');
}

export async function requestGeneration(kind: ArtifactKind, options: RequestInit) {
  let response: Response;
  let data: unknown;
  try {
    response = await fetch('/api/intent/artifact', options);
    data = await response.json();
  } catch {
    // A lost response can follow a successful quota claim. Never retry automatically.
    throw new Error(unconfirmed);
  }
  if (!record(data)) throw new Error(unconfirmed);
  if (!response.ok && typeof data.error === 'string' && data.error.trim()) throw new Error(data.error);
  if (!response.ok || data.error || data.kind !== kind || !complete(kind, data.artifact)) {
    throw new Error(unconfirmed);
  }
  const activity = Array.isArray(data.activity) ? data.activity.filter(validActivity) : [];
  return { artifact: data.artifact, activity };
}
