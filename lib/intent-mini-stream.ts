type Progress = { status: 'queued' } | { text: string; done: false };

const invalid = () => new Error('Invalid inference response. Please try again.');
// The API permits 32,000 UTF-16 units, each potentially escaped as \uXXXX.
const maxLine = 32000 * 6 + 128;

function parseLine(line: string): Progress | { text: string; done: true } {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch { throw invalid(); }
  if (!value || typeof value !== 'object') throw invalid();
  if ('error' in value) {
    if (typeof value.error !== 'string' || !value.error) throw invalid();
    throw new Error(value.error);
  }
  if ('status' in value) {
    if (value.status !== 'queued' || 'text' in value || 'done' in value) throw invalid();
    return { status: 'queued' };
  }
  if (!('text' in value) || typeof value.text !== 'string' || value.text.length > 32000 ||
      !('done' in value) || typeof value.done !== 'boolean') throw invalid();
  return { text: value.text, done: value.done };
}

// Only the final frame can supply an exportable answer. Progress is cumulative.
export async function readMiniAnswer(body: ReadableStream<Uint8Array>, progress: (event: Progress) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    while (true) {
      const chunk = await reader.read();
      try { pending += decoder.decode(chunk.value, { stream: !chunk.done }); }
      catch { throw invalid(); }
      let end: number;
      while ((end = pending.indexOf('\n')) !== -1) {
        if (end > maxLine) throw invalid();
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!line.trim()) continue;
        const event = parseLine(line);
        if ('done' in event && event.done) return event.text;
        progress(event);
      }
      if (pending.length > maxLine) throw invalid();
      if (chunk.done) throw new Error('The stream ended before completion. Please try again.');
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
