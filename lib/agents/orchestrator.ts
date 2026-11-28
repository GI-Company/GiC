/** Server-side, deterministic LooseMouth orchestration. No network or user data storage. */
export type Tier = 'free' | 'paid' | 'enhanced';
export type Mode = 'fast' | 'medium' | 'enhanced';
export type Agent = 'fast' | 'reasoning' | 'calculator' | 'vision' | 'research';
export type Effort = 'low' | 'medium' | 'high';
export type Plan = {
  agent: Agent;
  mode: Mode;
  effort: Effort;
  outputTokens: number;
  maxCalls: 1 | 2;
  deadlineMs: number;
  search: boolean;
  verifyEvidence: boolean;
};

export function planAgent(input: {
  message: string; mode: Mode; tier: Tier; authenticated: boolean;
  search: boolean; deep: boolean; image: boolean; math: boolean; greeting: boolean;
}): Plan {
  const mode = input.mode === 'enhanced' && input.tier !== 'enhanced' ? 'medium' : input.mode;
  const search = input.search && !input.greeting;
  const complex = input.message.length > 600 || /\b(?:derive|prove|debug|architect|step.by.step|compare|analy[sz]e|optimi[sz]e)\b/i.test(input.message);
  const agent: Agent = input.image ? 'vision' : search ? 'research' : input.math ? 'calculator' : (complex || mode !== 'fast') ? 'reasoning' : 'fast';
  const verifyEvidence = search && input.deep && input.authenticated && input.tier !== 'free';
  const effort: Effort = mode === 'enhanced' ? 'high' : mode === 'medium' || complex ? 'medium' : 'low';
  return {
    agent, mode, search, verifyEvidence,
    effort: input.greeting ? 'low' : effort,
    outputTokens: search ? (input.deep ? 3200 : 2048) : input.greeting ? 256 : mode === 'enhanced' ? 3200 : mode === 'medium' ? 2000 : complex ? 1600 : 1200,
    maxCalls: verifyEvidence ? 2 : 1,
    deadlineMs: search ? 75_000 : 45_000,
  };
}

/** Only unambiguous numeric expressions qualify for the no-cloud path. */
export function isBareArithmetic(message: string): boolean {
  const value = message.trim().replace(/^(?:calculate|evaluate|what is)\s+/i, '').replace(/[?=]\s*$/, '').trim();
  return value.length <= 128 && !value.includes('^') && /^[\d\s.+*/^()%\-]+$/.test(value) && /\d/.test(value) && /[+*/^%\-]/.test(value);
}

export type Evidence = { title?: string; url?: string; content?: string; published_date?: string };
export type Answer = { answer: string; sources: Evidence[] };
export type AgentRun = Answer & { calls: number; evidence: 'not_requested' | 'provider_links' | 'missing'; elapsedMs: number };

function hasEvidence(sources: Evidence[]): boolean {
  return sources.some(source => {
    try {
      const url = new URL(source.url || '');
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
    } catch { return false; }
  });
}

/** One primary call; an optional, bounded evidence recovery pass for paid deep research.
 * Never replace a usable first answer with an unsuccessful retry. No recursive agents.
 */
export async function runAdaptiveAgent(plan: Plan, call: (attempt: {
  recovery: boolean; maxOutputTokens: number; signal: AbortSignal;
}) => Promise<Answer>): Promise<AgentRun> {
  const start = Date.now();
  let calls = 0;
  const invoke = (recovery: boolean) => {
    const remaining = plan.deadlineMs - (Date.now() - start);
    if (calls >= plan.maxCalls || remaining < 1000) throw new Error('Agent budget exhausted.');
    calls++;
    return call({ recovery, maxOutputTokens: recovery ? Math.min(plan.outputTokens, 2048) : plan.outputTokens, signal: AbortSignal.timeout(Math.min(remaining, recovery ? 25_000 : plan.verifyEvidence ? 50_000 : remaining)) });
  };
  let result = await invoke(false);
  if (!result.answer.trim()) throw new Error('Empty agent answer.');
  if (plan.verifyEvidence && !hasEvidence(result.sources) && plan.maxCalls > 1 && plan.deadlineMs - (Date.now() - start) >= 5000) {
    try {
      const retry = await invoke(true);
      if (retry.answer.trim() && hasEvidence(retry.sources)) result = retry;
    } catch { /* Preserve the original answer and disclose absent evidence. */ }
  }
  return { ...result, calls, evidence: !plan.search ? 'not_requested' : hasEvidence(result.sources) ? 'provider_links' : 'missing', elapsedMs: Date.now() - start };
}
