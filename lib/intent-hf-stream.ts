// Gradio's /call API sends cumulative outputs as server-sent events.
export async function* gradioEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const limit = 100_000;
  let endedWithCR = false;
  let pending = '';
  let dataLength = 0;
  let event = '';
  let data: string[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      // A single read can contain many complete events. Bound individual
      // lines and the joined data payload independently of transport framing.
      let text: string;
      try {
        text = decoder.decode(chunk.value, { stream: !chunk.done });
      } catch (error) {
        // Never log provider payloads or decoder exceptions.
        console.warn('[intent-mini] Invalid UTF-8 in Hugging Face inference stream.');
        throw error;
      }
      // SSE permits CR, LF and CRLF. Dispatch CR immediately, absorbing
      // its optional LF even across empty reads or partial UTF-8 sequences.
      if (text.length) {
        if (endedWithCR && text.startsWith('\n')) text = text.slice(1);
        endedWithCR = text.endsWith('\r');
        if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
      }
      let start = 0;
      let end: number;
      while ((end = text.indexOf('\n', start)) !== -1) {
        if (pending.length + end - start > limit) throw new Error('Oversized inference event.');
        const line = pending + text.slice(start, end);
        pending = '';
        start = end + 1;
        if (!line) {
          if (event || data.length) yield { event, data: data.join('\n') };
          event = '';
          data = [];
          dataLength = 0;
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '');
          dataLength += value.length + (data.length ? 1 : 0);
          if (dataLength > limit) throw new Error('Oversized inference event.');
          data.push(value);
        }
      }
      if (pending.length + text.length - start > limit) throw new Error('Oversized inference event.');
      pending += text.slice(start);
      if (chunk.done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function inferenceError(detail: string, status?: number) {
  if (status === 401 || status === 403) return 'Hugging Face authentication failed. Check the server HF_TOKEN and its Space permissions.';
  if (status === 429 || /quota|rate.?limit|runs limit/i.test(detail)) return 'The Hugging Face account’s ZeroGPU quota is exhausted. Try again after its quota resets.';
  return 'Hugging Face inference is temporarily unavailable. Please try again shortly.';
}

export function inferenceInput(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request.');
  const b = body as Record<string, unknown>;
  if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 8000) throw new Error('Enter a prompt of 1–8000 characters.');
  if (b.checkpoint !== 'facts500' && b.checkpoint !== 'sft1000') throw new Error('Choose a supported checkpoint.');
  const temperature = b.temperature ?? 0.45, topK = b.topK ?? 25, maxTokens = b.maxTokens ?? 96;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 10) throw new Error('Temperature must be between 0 and 10.');
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 100) throw new Error('Top-K must be an integer from 1 to 100.');
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 128) throw new Error('Output length must be an integer from 1 to 128.');
  return [b.message.trim(), temperature, topK, maxTokens, b.checkpoint];
}
