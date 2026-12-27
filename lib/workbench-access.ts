import { consumeQuota } from '@/lib/inference-quota';
import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';

export const WORKBENCH_LIMIT = 8;
const WORKBENCH_WINDOW_SECONDS = 3600;

export function consumeWorkbenchQuota(userId: string) {
  const actorKey = `artifact:${createHash('sha256').update(userId).digest('hex')}`;
  return consumeQuota(actorKey, WORKBENCH_LIMIT, WORKBENCH_WINDOW_SECONDS);
}

export async function user(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: authorization,
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    // Do not coerce malformed identities into shared entitlement or quota keys.
    const identity: unknown = await response.json();
    if (!identity || typeof identity !== 'object' || !('id' in identity)) return null;
    const { id } = identity;
    if (typeof id !== 'string' || !id || id.trim() !== id) return null;
    return { id };
  } catch {
    return null;
  }
}

export async function entitlement(userId:string){const secret=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;if(!secret)return null;try{const url=new URL('/rest/v1/loosemouth_billing_entitlements',SUPABASE_URL);url.searchParams.set('select','tier,subscription_status');url.searchParams.set('user_id',`eq.${userId}`);url.searchParams.set('limit','1');const r=await fetch(url,{headers:{apikey:secret,Authorization:`Bearer ${secret}`},cache:'no-store',signal:AbortSignal.timeout(5000)});if(!r.ok)return null;const rows=await r.json() as Array<{tier?:string;subscription_status?:string}>;const row=rows[0];if(!row||!['active','trialing'].includes(row.subscription_status||''))return 'free' as const;return row.tier==='enhanced'?'enhanced' as const:row.tier==='paid'?'paid' as const:'free' as const;}catch{return null;}}
