export const FREE_HOURLY_REQUESTS = 10;

const subscriptionStatuses = new Set([
  'active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused',
]);

// An empty lookup is authoritative. A malformed response cannot establish a tier.
type EntitlementRow = Record<string, unknown> & {
  tier: 'free' | 'paid' | 'enhanced';
  subscription_status: string | null;
};

export function parseLoosemouthEntitlementRows(rows: unknown): EntitlementRow | null | undefined {
  if (!Array.isArray(rows) || rows.length > 1) return undefined;
  if (rows.length === 0) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const { tier, subscription_status } = row;
  if (tier !== 'free' && tier !== 'paid' && tier !== 'enhanced') return undefined;
  if (subscription_status === null && tier === 'free') return { ...row, tier, subscription_status };
  if (typeof subscription_status !== 'string' || !subscriptionStatuses.has(subscription_status)) return undefined;
  return { ...row, tier, subscription_status };
}
