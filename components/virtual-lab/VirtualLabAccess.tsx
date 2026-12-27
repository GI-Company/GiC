'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { checkoutAccessToken, AUTH_STORAGE_KEY } from '@/lib/checkout-intent';
import { getPreferences } from '@/lib/loosemouth-persistence';
import { setWorkspaceAnalytics } from '@/lib/workspace-privacy';
import { rememberLabSettings } from '@/lib/lab-sharing';
import { studioTierFromEntitlement, type StudioTier } from '@/lib/virtual-lab-studio';
import VirtualLabStudio from './VirtualLabStudio';

type AccountState = 'checking' | 'guest' | 'free' | 'allowed' | 'error';
export default function VirtualLabAccess({privateReaderEnabled=false}:{
  privateReaderEnabled?:boolean;
}) {
  const [token,setToken] = useState<string|null>(null);
  const [tier,setTier] = useState<StudioTier>('free');
  const [state,setState] = useState<AccountState>('checking');
  const [error,setError] = useState('');
  const [attempt,setAttempt] = useState(0);

  // Session checks can complete while the previous account's DOM is still mounted.
  // Never restart capture after opening private research in this lab session.
  const privateSession = useRef(false);
  const markPrivate = useCallback(() => { privateSession.current = true; }, []);

  const [account,setAccount] = useState('');
  const [checking,setChecking] = useState(false);
  // Hide during rotation. Key the studio by the verified account so ordinary
  // token refreshes preserve unsaved notes but account changes remount it.
  useEffect(() => {
    if (!token || checking) return;
    function reconcile() {
      try {
        if (JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null')?.access_token === token) return;
      } catch { /* Storage is unavailable. Close the private view. */ }
      setWorkspaceAnalytics(null);
      setChecking(true);
      setAttempt(value => value + 1);
    }
    function onStorage(e: StorageEvent) {
      if (e.key === AUTH_STORAGE_KEY || e.key === null) reconcile();
    }
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', reconcile);
    window.addEventListener('gic-session-change', reconcile);
    window.addEventListener('focus', reconcile);
    reconcile();
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', reconcile);
      window.removeEventListener('gic-session-change', reconcile);
      window.removeEventListener('focus', reconcile);
    };
  }, [token,checking]);

  const cockpitActive = state === 'allowed';
  useEffect(() => {
    if (cockpitActive) return;
    function rememberLink() {
      const hash = window.location.hash;
      if (!hash) return; // A fragment-free sign-in return keeps the pending link.
      try { rememberLabSettings(sessionStorage, hash); }
      catch { /* Direct shared links still work without session storage. */ }
    }
    rememberLink();
    window.addEventListener('hashchange', rememberLink);
    return () => window.removeEventListener('hashchange', rememberLink);
  }, [cockpitActive]);

  useEffect(()=>{
    let active=true;
    setWorkspaceAnalytics(null);
    function applyPreference(enabled: boolean) {
      if (active && (!enabled || !privateSession.current)) setWorkspaceAnalytics(enabled);
    }
    async function check() {
      try {
        const accessToken = await checkoutAccessToken();
        if (!active) return;
        if (!accessToken) {
          setToken(null); setTier('free'); setState('guest');
          applyPreference(true); return;
        }
        const response=await fetch('/api/virtual-lab',{
          method:'GET',headers:{Authorization:'Bearer '+accessToken},cache:'no-store',
        });
        if (!active) return;
        if (response.status===401) {
          setToken(null);setTier('free');setState('guest');
          applyPreference(true);return;
        }
        if (response.status===403) {
          setToken(null);setTier('free');setState('free');
          applyPreference(true);return;
        }
        if (!response.ok) throw new Error('Your paid VirtualLab access could not be verified. Refresh access to retry.');
        const data=await response.json() as {authorized?:boolean;tier?:string;accountId?:string};
        if (data.authorized!==true || !data.accountId) throw new Error('The lab subscription response was not authorized.');
        // Privacy is resolved independently of tier. Browser metadata is never
        // used for server-side authorization or research project membership.
        try {
          const preferences=await getPreferences(accessToken,data.accountId);
          applyPreference(preferences?.data_collection_enabled===true);
        } catch {
          if (active) setWorkspaceAnalytics(false);
        }
        if (active) {
          const stored=JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY)||'null');
          if (stored?.access_token!==accessToken) {
            setToken(null);setTier('free');setState('checking');
            setAttempt(value=>value+1);
            return;
          }
          setAccount(data.accountId);setToken(accessToken);setTier(studioTierFromEntitlement(data.tier));
          setError('');setState('allowed');
        }
      } catch(cause) {
        if(active) {
          setToken(null);setTier('free');setState('error');
          setError(cause instanceof Error?cause.message:'Subscription verification is temporarily unavailable.');
          // Keep analytics paused without overwriting a stored preference during an outage.
          setWorkspaceAnalytics(null);
        }
      }
    }
    void check().finally(()=>{if(active)setChecking(false);});
    return ()=>{active=false;setWorkspaceAnalytics(null);};
  },[attempt]);

  return <>
  {(state==='checking'||checking) && <div role="status" aria-busy="true" className="mx-auto max-w-6xl px-6 py-20 text-center text-sm text-slate-600">
    Checking your GIC session and available research tools…
  </div>}
  {state!=='checking' && <div hidden={checking}>
    <VirtualLabStudio markPrivate={markPrivate} key={token?account:'public'} tier={tier}
      accountState={state} accessToken={token}
      privateReaderEnabled={privateReaderEnabled} accessError={error}/>
  </div>}
  </>;
}
