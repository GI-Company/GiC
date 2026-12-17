import { browserSession } from '@/lib/browser-session';
export { AUTH_STORAGE_KEY } from '@/lib/browser-session';

export type CheckoutPlan = 'paid' | 'enhanced';
export function checkoutPlan(value: string | null | undefined): CheckoutPlan | null {
  return value === 'paid' || value === 'enhanced' ? value : null;
}
export function signupForPlan(plan: CheckoutPlan) {
  return `/intent?signup=1&plan=${plan}`;
}
export function pricingForPlan(plan: CheckoutPlan) {
  return `/pricing?plan=${plan}#plans`;
}

export async function checkoutAccessToken(): Promise<string | null> {
  return (await browserSession())?.access_token ?? null;
}

// Only fixed, same-site destinations can survive an auth callback.
const labReturns = {
  'virtual-lab-demo': { path: '/virtual-lab/demo', label: 'VirtualLab Studio' },
  'virtual-lab-research': { path: '/virtual-lab/research', label: 'the private research workspace' },
  'virtual-lab-plans': { path: '/virtual-lab/plans', label: 'VirtualLab plans' },
  'virtual-lab-beta': { path: '/virtual-lab/beta#feedback', label: 'VirtualLab beta feedback' },
} as const;

export type LabReturn = keyof typeof labReturns;

export function labReturn(value: string | null) {
  if (!value || !Object.prototype.hasOwnProperty.call(labReturns, value)) return null;
  const key = value as LabReturn;
  return { key, ...labReturns[key] };
}

export function labSignIn(target: LabReturn) {
  return `/intent?signin=1&return_to=${target}`;
}
