// Keep one unresolved submission in memory for this workspace only. Never
// automatically resend or persist prompts, credentials or attachment data.
export function createIntentSender() {
  let pending: { body: string; id: string } | null = null;
  return {
    reset() { pending = null; },
    async post(body: string, accessToken?: string) {
      const request = pending?.body === body ? pending : { body, id: crypto.randomUUID() };
      pending = request;
      const response = await fetch('/api/intent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': request.id,
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body,
      });
      const data = await response.json();
      // Keep the original ID across session refresh after a potentially committed claim.
      if (pending === request && response.status < 500 && response.status !== 401 && response.status !== 409) pending = null;
      return { response, data };
    },
  };
}
