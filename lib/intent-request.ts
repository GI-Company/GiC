// Keep one unresolved submission in memory for this workspace only. Never
// automatically resend or persist prompts, credentials or attachment data.
export function createIntentSender() {
  let pending: { body: string; id: string } | null = null;
  return {
    reset() { pending = null; },
    async post(body: string, accessToken?: string) {
      const retry = pending?.body === body ? pending : null;
      const request = retry ?? { body, id: crypto.randomUUID() };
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
      // A rejection on retry says nothing about whether the earlier attempt
      // spent quota. Only a successful response settles an unresolved retry.
      const initialRejection = !retry && response.status >= 400 && response.status < 500
        && response.status !== 401 && response.status !== 409;
      if (pending === request && (response.ok || initialRejection)) pending = null;
      return { response, data };
    },
  };
}
