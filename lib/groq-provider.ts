/** Server-only LooseMouth inference on Groq. */
export const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
export type HostedMode = 'fast' | 'medium' | 'enhanced';
type Effort = 'low' | 'medium' | 'high';
type Source = { title?: string; url?: string; content?: string; published_date?: string };

export function getGroqKey(): string | null {
  return process.env.GROQ_API?.trim() || process.env.GROQ_API_KEY?.trim() || null;
}

function modelId(value: string | undefined, fallback: string): string {
  const id = value?.trim() || fallback;
  if (!/^[a-zA-Z0-9._/-]{1,100}$/.test(id)) throw new Error('Invalid Groq model configuration.');
  return id;
}

export function groqModelForMode(mode: HostedMode): string {
  const overrides = {
    fast: process.env.GIC_GROQ_FAST_MODEL,
    medium: process.env.GIC_GROQ_MEDIUM_MODEL,
    enhanced: process.env.GIC_GROQ_ENHANCED_MODEL,
  };
  return modelId(overrides[mode], mode === 'enhanced' ? 'openai/gpt-oss-120b' : 'openai/gpt-oss-20b');
}

export function groqVisionModel(): string {
  return modelId(process.env.GIC_GROQ_VISION_MODEL, 'qwen/qwen3.8-27b');
}

export function reasoningForGroq(model: string, effort: Effort): { reasoning_effort?: Effort } {
  return /^openai\/gpt-oss-(20b|120b)$/.test(model) ? { reasoning_effort: effort } : {};
}

type SearchMessage = {
  content?: string;
  annotations?: Array<{ url?: string; title?: string; url_citation?: Source }>;
  executed_tools?: Array<{ search_results?: Source[] | { results?: Source[] } }>;
};

export function groqSearchSources(message: SearchMessage): Source[] {
  const results = (message.executed_tools ?? []).flatMap(tool =>
    Array.isArray(tool.search_results) ? tool.search_results : tool.search_results?.results ?? []);
  const annotated = (message.annotations ?? []).map(annotation => annotation.url_citation ?? annotation);
  return [...results, ...annotated].filter(source => {
    if (typeof source?.url !== 'string') return false;
    try {
      const parsed = new URL(source.url);
      return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
    } catch { return false; }
  });
}

/** Greetings and acknowledgements do not require a provider web-tool call. */
export function isSearchOptionalGreeting(message: string): boolean {
  return /^(?:hello|hi|hey|good morning|good afternoon|good evening|thanks|thank you|bye|goodbye)[.!?,\s]*$/i.test(message.trim());
}

export function groqSearchModel(model: string): string {
  return /^openai\/gpt-oss-(20b|120b)$/.test(model) ? model : 'openai/gpt-oss-20b';
}

export async function groundedGroqAnswer({key, model, system, prompt, maxOutputTokens, signal}: {
  key: string; model: string; system: string; prompt: string; maxOutputTokens: number; signal: AbortSignal;
}): Promise<{ answer: string; sources: Source[] }> {
  const searchModel = groqSearchModel(model);
  const upstream = await fetch(GROQ_CHAT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: searchModel,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      max_completion_tokens: maxOutputTokens,
      reasoning_effort: 'medium',
      tools: [{ type: 'browser_search' }],
      tool_choice: 'auto',
    }),
    cache: 'no-store',
    signal,
  });
  if (!upstream.ok) {
    // Log status/model only: never record API keys, user prompts, or provider response bodies.
    console.warn('[loosemouth:groq-search] upstream rejected request', { status: upstream.status, model: searchModel });
    throw new Error(upstream.status === 429 ? 'Groq rate limit reached.' : 'Groq grounded search unavailable.');
  }
  const data = await upstream.json() as { choices?: Array<{ message?: SearchMessage }> };
  const message = data.choices?.[0]?.message;
  const answer = message?.content?.trim();
  if (!message || !answer) {
    console.warn('[loosemouth:groq-search] empty answer', { model: searchModel });
    throw new Error('Groq did not return a search answer.');
  }
  return {answer, sources:groqSearchSources(message)};
}
