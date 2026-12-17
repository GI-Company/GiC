import { SUPABASE_URL } from '@/lib/supabase-public';

// A lost response may follow a committed increment. Never retry the RPC here.
export const QUOTA_UNAVAILABLE = 'We could not verify your usage limit. This request may have counted toward your limit.';

function unavailable(reason: 'configuration' | 'authorization' | 'upstream' | 'malformed' | 'timeout' | 'network') {
  console.error('inference_quota_unavailable', reason);
  return null;
}

export async function consumeQuota(actorKey: string, limit: number, windowSeconds: number, intentRequestId?: string) {
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !secret) return unavailable('configuration');
  try {
    const rpc = intentRequestId ? 'consume_inference_quota_once' : 'consume_inference_quota';
    const response = await fetch(new URL('/rest/v1/rpc/' + rpc, SUPABASE_URL), {
      method: 'POST',
      headers: { apikey: secret, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_actor_key: actorKey, p_limit: limit, p_window_seconds: windowSeconds,
        ...(intentRequestId ? { p_operation: 'intent', p_request_id: intentRequestId } : {}),
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return unavailable(response.status === 401 || response.status === 403 ? 'authorization' : 'upstream');
    const data: unknown = await response.json();
    // The RPC returns one decision. Only an explicit denial means the limit was reached.
    if (!Array.isArray(data) || data.length !== 1 || !data[0] || typeof data[0] !== 'object') return unavailable('malformed');
    const { allowed, remaining, reset_at: resetAt, duplicate } = data[0] as Record<string, unknown>;
    if (intentRequestId) {
      if (duplicate === true && allowed === false) return { duplicate: true, allowed: false, remaining: 0, resetAt: null };
      if (duplicate !== false) return unavailable('malformed');
    }
    if (typeof allowed !== 'boolean' || typeof remaining !== 'number' || !Number.isInteger(remaining)) return unavailable('malformed');
    if (remaining < 0 || remaining >= limit || (!allowed && remaining !== 0)) return unavailable('malformed');
    if (typeof resetAt !== 'string' || !Number.isFinite(Date.parse(resetAt)) || /[\r\n]/.test(resetAt)) return unavailable('malformed');
    return { duplicate: false, allowed, remaining, resetAt };
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? error.name : null;
    if (name === 'SyntaxError') return unavailable('malformed');
    return unavailable(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network');
  }
}
