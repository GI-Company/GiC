/** Campaign inspection is optional; identity, entitlement and integrity failures are not. */
export type ResearchFailureKind = 'signed-out' | 'denied' | 'unavailable' | 'integrity' | 'revoked';

export function campaignReadDisposition(kind: ResearchFailureKind): 'deny' | 'show-observations' {
  return kind === 'revoked' || kind === 'unavailable' ? 'show-observations' : 'deny';
}

export const emptySelection = { projectKey: '', experimentId: '', campaignId: '' };
export type ResearchSelection = typeof emptySelection;

// Child IDs are scoped to their parent. Invalidate them before effects build URLs.
export function selectResearchRecord(current: ResearchSelection, field: keyof ResearchSelection, value: string): ResearchSelection {
  if (field === 'projectKey') return { ...emptySelection, projectKey: value };
  if (field === 'experimentId') return { ...current, experimentId: value, campaignId: '' };
  return { ...current, campaignId: value };
}
