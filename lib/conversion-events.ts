import { analyticsDecision, PRIVACY_EVENT } from '@/lib/workspace-privacy';

type ConversionEvent = 'gic_tool_opened' | 'gic_run_completed' | 'gic_example_copied' | 'gic_settings_shared' | 'gic_result_exported' | 'gic_cta_clicked' | 'gic_signup_viewed' | 'gic_auth_submitted' | 'gic_auth_success' | 'gic_email_confirmation_required' | 'gic_auth_failed' | 'gic_plan_selected' | 'gic_checkout_started' | 'gic_checkout_failed' | 'gic_answer_received' | 'gic_subscription_activated';
type Properties = {
  tool?: 'groq' | 'facts500' | 'sft1000' | 'bitvision' | 'virtual_lab' | 'rho' | 'optics';
  format?: 'curl' | 'python' | 'markdown';
  plan?: 'paid' | 'enhanced';
  method?: 'email' | 'google';
  mode?: 'signin' | 'signup';
  placement?: 'home' | 'home_account_strip' | 'home_video' | 'home_featured_demo' | 'pricing' | 'workspace' | 'navigation';
  action?: 'try_free' | 'create_account' | 'view_plans' | 'view_paid_workspaces' | 'research_from_video' | 'fund_from_video' | 'open_bitvision_demo';
  access?: 'guest' | 'account';
  first_in_session?: boolean;
  status?: 'active' | 'trialing';
  reason?: 'session_expired' | 'checkout_unavailable' | 'auth_rejected' | 'auth_timeout';
};
// Only these non-content fields enter analytics; no prompts, answers, credentials,
// user IDs, email addresses, provider error strings, or checkout session IDs.
const fields = new Set(['tool','format','plan','method','mode','placement','action','access','first_in_session','status','reason']);
const pending: { name: ConversionEvent; properties: Properties; at: number }[] = [];
let listening = false;

export function flushConversionEvents() {
  const decision = analyticsDecision();
  if (decision === false) { pending.length = 0; return; }
  if (decision !== true || !window.posthog?.capture) return;
  for (const item of pending.splice(0)) {
    if (Date.now() - item.at < 30_000) {
      try { window.posthog.capture(item.name, item.properties); } catch { /* Analytics cannot block signup or checkout. */ }
    }
  }
}

export function trackConversion(name: ConversionEvent, properties: Properties = {}) {
  if (typeof window === 'undefined') return;
  if (!listening) {
    window.addEventListener(PRIVACY_EVENT, flushConversionEvents);
    listening = true;
  }
  if (analyticsDecision() === false) return;
  const safe = Object.fromEntries(Object.entries(properties).filter(([key]) => fields.has(key))) as Properties;
  pending.push({ name, properties: safe, at: Date.now() });
  if (pending.length > 25) pending.shift();
  flushConversionEvents();
}
