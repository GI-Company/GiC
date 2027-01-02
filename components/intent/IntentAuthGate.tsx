'use client';

import { FREE_HOURLY_REQUESTS } from '@/lib/loosemouth-entitlements';
import Image from 'next/image';
import Link from 'next/link';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { checkoutPlan, labReturn, pricingForPlan, type CheckoutPlan } from '@/lib/checkout-intent';
import { trackConversion } from '@/lib/conversion-events';
import { setWorkspaceAnalytics } from '@/lib/workspace-privacy';
import IntentClient from '@/components/intent/IntentClient';
import IntentMiniStudio from '@/components/intent/IntentMiniStudio';
import IntentPwaControls from '@/components/intent/IntentPwaControls';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';
import { AUTH_STORAGE_KEY as STORAGE_KEY, browserSession, clearBrowserSession, saveBrowserSession, workspaceSession, type AuthSession } from '@/lib/browser-session';

const refreshError = 'We could not refresh your session. Reload to retry or sign in again.';

function normalizeSession(value: AuthSession): AuthSession {
  const expiresAt = value.expires_at || (value.expires_in ? Math.floor(Date.now() / 1000) + value.expires_in : undefined);
  return { ...value, expires_at: expiresAt };
}

export default function IntentAuthGate() {
  const [renewing, setRenewing] = useState<AuthSession | null>(null);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [checked, setChecked] = useState(false);
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [googlePending, setGooglePending] = useState(false);
  const googlePendingRef = useRef(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [showAuth, setShowAuth] = useState(false);
  const [miniRequested, setMiniRequested] = useState(false);
  const [returnToLab, setReturnToLab] = useState<ReturnType<typeof labReturn>>(null);
  const [plan, setPlan] = useState<CheckoutPlan | null>(null);
  const authViewTracked = useRef(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setMiniRequested(params.get('mini') === '1');
    setPlan(checkoutPlan(params.get('plan')));
    setReturnToLab(labReturn(params.get('return_to')));
    if (params.get('signin') === '1') setShowAuth(true);
    if (params.get('signup') === '1') {
      setMode('signup');
      setShowAuth(true);
    }
  }, []);

  useEffect(() => {
    // A cancelled provider navigation can restore this page from the back/forward cache.
    const resetGoogle = (event: PageTransitionEvent) => {
      if (event.persisted) {
        googlePendingRef.current = false;
        setGooglePending(false);
      }
    };
    window.addEventListener('pageshow', resetGoogle);
    return () => window.removeEventListener('pageshow', resetGoogle);
  }, []);

  const persist = useCallback(async (next: AuthSession) => {
    await saveBrowserSession(next);
    setSession(next);
  }, []);

  useEffect(() => {
    let active = true;
    async function restore() {
      const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const query = new URLSearchParams(window.location.search);
      const callbackError = hash.get('error_code') || query.get('error_code') || hash.get('error') || query.get('error');
      const callbackDescription = hash.get('error_description') || query.get('error_description') || '';
      const isOAuthCallback = Boolean(callbackError || callbackDescription || hash.has('access_token') || hash.has('refresh_token'));
      const clearCallback = () => {
        for (const key of ['error', 'error_code', 'error_description']) query.delete(key);
        const search = query.toString();
        window.history.replaceState(null, '', window.location.pathname + (search ? '?' + search : ''));
      };
      try {
        if (callbackError || callbackDescription) {
          const stateExpired = /state|expired/i.test(callbackError || '') || /state.*expired|state not found/i.test(callbackDescription);
          throw new Error(stateExpired
            ? 'Your Google sign-in attempt expired or was already used. Please select Continue with Google again.'
            : 'Google sign-in could not be completed. Please try again.');
        }
        const oauthAccessToken = hash.get('access_token');
        const oauthRefreshToken = hash.get('refresh_token');
        const oauthExpiresIn = Number(hash.get('expires_in') || 0);
        if (isOAuthCallback && (!oauthAccessToken || !oauthRefreshToken)) {
          throw new Error('Your sign-in response was incomplete. Please try again.');
        }
        if (oauthAccessToken && oauthRefreshToken) {
          const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: {
              apikey: SUPABASE_PUBLISHABLE_KEY,
              Authorization: `Bearer ${oauthAccessToken}`,
            },
          });
          if (!userResponse.ok) throw new Error('Your sign-in could not be completed. Please try again.');
          const user = await userResponse.json() as AuthSession['user'];
          if (!user?.id) throw new Error('Your sign-in could not be verified.');
          const oauthSession = normalizeSession({
            access_token: oauthAccessToken,
            refresh_token: oauthRefreshToken,
            expires_in: oauthExpiresIn || 3600,
            user,
          });
          if (!active) return;
          await persist(oauthSession);
          clearCallback();
          trackConversion('gic_auth_success', { method: 'google', ...(checkoutPlan(query.get('plan')) ? { plan: checkoutPlan(query.get('plan'))! } : {}) });
          return;
        }

        const current = await browserSession();
        if (active && current?.refresh_token) setSession(current);
      } catch (cause) {
        if (!active) return;
        if (isOAuthCallback) {
          clearCallback();
          setShowAuth(true);
          setError(cause instanceof Error ? cause.message : 'Sign-in failed. Please try again.');
          trackConversion('gic_auth_failed', { method: 'google', reason: 'auth_rejected' });
        } else {
          setShowAuth(true);
          setError(refreshError);
        }
      } finally {
        if (active) setChecked(true);
      }
    }
    void restore();
    return () => { active = false; };
  }, [persist]);

  useEffect(() => {
    if (!session) return;
    let revision = 0;
    let scheduled = false;
    const reconcile = async () => {
      const request = ++revision;
      try {
        if (!session.expires_at || session.expires_at <= Date.now() / 1000) {
          setRenewing(session);
        }
        const next = await workspaceSession(session, scheduled);
        if (request !== revision) return;
        setSession(current => current === session ? next : current);
      } catch {
        if (request !== revision) return;
        setSession(null);
        setShowAuth(true);
        setError(refreshError);
      } finally {
        if (request === revision) setRenewing(null);
      }
    };
    const restore = () => { void reconcile(); };
    function onStorage(event: StorageEvent) {
      if (event.key === STORAGE_KEY || event.key === null) restore();
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') restore();
    }
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', onVisibility);
    restore();
    const delay = Math.max((session.expires_at || 0) * 1000 - Date.now() - 60_000, 10_000);
    const timer = window.setTimeout(() => { scheduled = true; restore(); }, delay);
    return () => {
      revision++;
      window.clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session]);

  const authenticated = Boolean(session?.access_token);

  useEffect(() => {
    if (checked && !authenticated) {
      // A temporary refresh failure must not reset the stored account's analytics preference.
      try { setWorkspaceAnalytics(localStorage.getItem(STORAGE_KEY) ? null : true); }
      catch { setWorkspaceAnalytics(null); }
    }
    return () => setWorkspaceAnalytics(null);
  }, [checked, authenticated]);

  useEffect(() => {
    if (checked && showAuth && !session && !authViewTracked.current) {
      authViewTracked.current = true;
      trackConversion('gic_signup_viewed', { mode, ...(plan ? { plan } : {}) });
    }
  }, [checked, showAuth, session, mode, plan]);

  useEffect(() => {
    if (checked && session?.access_token) {
      if (plan) window.location.replace(pricingForPlan(plan));
      else if (returnToLab) window.location.replace(returnToLab.path);
    }
  }, [checked, session?.access_token, plan, returnToLab]);

  function intentRedirectUrl() {
    const host = window.location.hostname;
    const origin = host === 'globalintentcompany.space' || host === 'www.globalintentcompany.space'
      ? 'https://www.globalintentcompany.space' : window.location.origin;
    const url = new URL('/intent', origin);
    if (plan) url.searchParams.set('plan', plan);
    else if (returnToLab) url.searchParams.set('return_to', returnToLab.key);
    return url.toString();
  }

  function signInWithGoogle() {
    if (googlePendingRef.current || busy) return;
    googlePendingRef.current = true;
    setGooglePending(true);
    setError('');
    setNotice('');
    try {
      trackConversion('gic_auth_submitted', { method: 'google', mode, ...(plan ? { plan } : {}) });
      const authorizeUrl = new URL(`${SUPABASE_URL}/auth/v1/authorize`);
      authorizeUrl.searchParams.set('provider', 'google');
      authorizeUrl.searchParams.set('redirect_to', intentRedirectUrl());
      window.location.assign(authorizeUrl.toString());
    } catch {
      googlePendingRef.current = false;
      setGooglePending(false);
      setError('Could not start Google sign-in. Please try again.');
    }
  }

  function selectMode(next: typeof mode) {
    if (next !== mode) setPassword('');
    setMode(next);
    setError('');
    setNotice('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || googlePendingRef.current) return;
    setBusy(true);
    setError('');
    setNotice('');
    trackConversion('gic_auth_submitted', { method: 'email', mode, ...(plan ? { plan } : {}) });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    try {
      const endpoint = mode === 'signup'
        ? `${SUPABASE_URL}/auth/v1/signup?redirect_to=${encodeURIComponent(intentRedirectUrl())}`
        : `${SUPABASE_URL}/auth/v1/token?grant_type=password`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: email.trim(), password }),
        signal: controller.signal,
      });
      const data = await response.json() as AuthSession & { message?: string; error_description?: string; msg?: string };
      window.clearTimeout(timer);
      if (!response.ok) throw new Error(data.message || data.error_description || data.msg || 'Authentication failed.');

      if (data.access_token && data.refresh_token) {
        trackConversion('gic_auth_success', { method: 'email', mode, ...(plan ? { plan } : {}) });
        await persist(normalizeSession(data));
        setPassword('');
        return;
      }

      if (mode === 'signup') {
        trackConversion('gic_email_confirmation_required', { method: 'email', mode: 'signup', ...(plan ? { plan } : {}) });
        setNotice('Account created. Check your email to confirm your address, then sign in.');
        setMode('signin');
        setPassword('');
        return;
      }
      throw new Error('No session was returned.');
    } catch (cause) {
      trackConversion('gic_auth_failed', { method: 'email', mode, reason: controller.signal.aborted ? 'auth_timeout' : 'auth_rejected' });
      if (controller.signal.aborted) {
        setError(mode === 'signup'
          ? 'The request timed out. Check your email for a confirmation before trying again.'
          : 'Sign-in timed out. Please try again.');
      } else {
        setError(cause instanceof Error ? cause.message : 'Authentication failed.');
      }
    } finally {
      window.clearTimeout(timer);
      setBusy(false);
    }
  }

  async function signOut() {
    const token = session?.access_token;
    setSession(null);
    try {
      if (session) await clearBrowserSession(session);
    } catch {
      setShowAuth(true);
      setError('Could not clear the saved session. Clear site data on this device before leaving.');
    }
    if (!token) return;
    try {
      await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${token}`,
        },
      });
    } catch {
      // Local session is already cleared.
    }
  }

  if (miniRequested) {
    return <IntentMiniStudio />;
  }

  if (!checked || (session && renewing === session)) {
    return <main className="min-h-screen bg-white" aria-busy="true" />;
  }

  if (session?.access_token && (plan || returnToLab)) {
    return <main role="status" className="p-6">Returning to {plan ? 'pricing' : returnToLab?.label}…</main>;
  }

  if (session?.access_token) {
    return (
      <IntentClient
        key={session?.user?.id || (session?.access_token ? 'account' : 'guest')}
        accessToken={session.access_token}
        accountUserId={session.user?.id}
        accountEmail={session.user?.email || email}
        accountName={session.user?.user_metadata?.full_name || session.user?.user_metadata?.name}
        accountProvider={session.user?.app_metadata?.provider}
        onSignOut={signOut}
      />
    );
  }

  if (!showAuth) {
    return (
      <IntentClient
        key={session?.user?.id || (session?.access_token ? 'account' : 'guest')}
        accountName="Guest"
        onRequireAuth={() => { setMode('signup'); setShowAuth(true); }}
      />
    );
  }

  return (
    <main data-ph-mask className="ph-no-capture min-h-screen bg-white px-4 py-6 text-slate-950 sm:px-6">
      <div className="mx-auto max-w-5xl">
        <nav className="flex items-center justify-between gap-4 border-b border-slate-200 pb-5">
          <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-950">
            <ArrowLeft size={16} /> Main site
          </Link>
          <div className="flex items-center gap-4">
            <Link href="/research" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-950">
              Research
            </Link>
            <Link href="/systems" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-700 hover:text-slate-950">
              Systems <ExternalLink size={14} />
            </Link>
          </div>
        </nav>
      </div>
      <div className="mx-auto grid min-h-[78vh] max-w-5xl items-center gap-10 lg:grid-cols-[1.1fr_0.9fr]">
        <section>
          <div className="mb-6 flex items-center gap-4">
            <Image
              src="/images/loosemouth-model-logo.png"
              alt="LooseMouth"
              width={1456}
              height={1080}
              priority
              sizes="88px"
              className="h-auto w-20"
            />
            <div>
              <p className="text-sm font-semibold text-slate-950">LooseMouth</p>
              <p className="text-xs font-medium uppercase tracking-[0.14em] text-blue-700">INTENT model family</p>
            </div>
          </div>
          <p className="text-sm font-semibold uppercase tracking-[0.14em] text-blue-700">LooseMouth · Research access</p>
          <h1 className="mt-4 max-w-2xl text-4xl font-semibold tracking-tight text-slate-950 sm:text-5xl">{plan ? `Continue to ${plan === 'paid' ? 'Paid' : 'Enhanced'}` : returnToLab ? `Continue to ${returnToLab.label}` : mode === 'signup' ? 'Create your free account.' : 'Sign in to LooseMouth.'}</h1>
          <p className="mt-5 max-w-xl text-base leading-7 text-slate-600">
            {plan ? 'Create an account or sign in to keep your selected plan. You will return to pricing to review the trial and continue to Stripe checkout.' : returnToLab ? 'Sign in or create a GIC account to return to VirtualLab. Signing in does not start a trial or subscription.' : `A free account gives you ${FREE_HOURLY_REQUESTS} requests per hour and saves your conversations. No payment card is required for Free access.`}
          </p>
          <div className="mt-8 border-l border-blue-200 pl-5 text-sm leading-7 text-slate-500">
            <p>Guest access includes 5 messages to try the workspace. A free account includes {FREE_HOURLY_REQUESTS} requests per hour.</p>
            <p>Your password is handled by Supabase Auth. Hosted inference is currently provided through Groq while Global Intent Company develops private AI models and infrastructure.</p>
          </div>
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl sm:p-8">
          <div className="flex rounded-lg bg-slate-100 p-1">
            <button type="button" disabled={busy || googlePending} aria-pressed={mode === 'signin'} onClick={() => selectMode('signin')} className={`flex-1 rounded-md px-3 py-2 text-sm font-semibold ${mode === 'signin' ? 'bg-white text-slate-950' : 'text-slate-600'}`}>Sign in</button>
            <button type="button" disabled={busy || googlePending} aria-pressed={mode === 'signup'} onClick={() => selectMode('signup')} className={`flex-1 rounded-md px-3 py-2 text-sm font-semibold ${mode === 'signup' ? 'bg-white text-slate-950' : 'text-slate-600'}`}>Create account</button>
          </div>

          <button
            type="button"
            onClick={signInWithGoogle}
            disabled={busy || googlePending}
            className="mt-6 flex w-full items-center justify-center gap-3 rounded-lg border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-950 hover:bg-slate-100"
          >
            <span aria-hidden="true" className="text-base font-bold">G</span>
            {googlePending ? 'Connecting to Google…' : 'Continue with Google'}
          </button>

          <div className="my-5 flex items-center gap-3 text-xs uppercase tracking-[0.12em] text-slate-500">
            <span className="h-px flex-1 bg-slate-200" />
            <span>or use email</span>
            <span className="h-px flex-1 bg-slate-200" />
          </div>

          <form onSubmit={submit} className="space-y-4">
            <label className="block">
              <span className="text-sm font-medium text-slate-700">Email</span>
              <input type="email" disabled={busy || googlePending} required autoComplete="email" value={email} onChange={(event) => { setEmail(event.target.value); setNotice(''); setError(''); }} className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-3 text-slate-950 outline-none focus:border-blue-500" />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-slate-700">Password</span>
              <input type="password" disabled={busy || googlePending} required minLength={8} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-3 text-slate-950 outline-none focus:border-blue-500" />
            </label>
            <button disabled={busy || googlePending} type="submit" className="w-full rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
              {busy ? 'Working…' : mode === 'signup' ? 'Create account' : 'Sign in'}
            </button>
          </form>

          {notice && <p role="status" className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>}
          {error && <p role="alert" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{error}</p>}

          <div className="mt-6 border-t border-slate-200 pt-5">
            <p className="mb-3 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Install LooseMouth</p>
            <IntentPwaControls />
          </div>
        </section>
      </div>
    </main>
  );
}
