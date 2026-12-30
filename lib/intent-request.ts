function hasValidSources(sources: unknown) {
  if (sources === undefined) return true;
  return Array.isArray(sources) && sources.every(source =>
    source && typeof source === 'object' &&
    typeof source.title === 'string' && typeof source.url === 'string' &&
    typeof source.snippet === 'string' && typeof source.date === 'string');
}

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
      // A parseable 2xx can still be incomplete after a committed claim.
      // Let the composer restore the draft and retain the key for a manual retry.
      if (response.ok && (typeof data?.answer !== 'string' || !data.answer.trim()
        || typeof data.session_id !== 'string' || !data.session_id.trim()
        || !hasValidSources(data.sources))) {
        throw new Error('LooseMouth returned an incomplete response. This request may have counted toward your limit.');
      }
      // A rejection on retry says nothing about whether the earlier attempt
      // spent quota. Only a successful response settles an unresolved retry.
      const initialRejection = !retry && response.status >= 400 && response.status < 500
        && response.status !== 401 && response.status !== 409;
      if (pending === request && (response.ok || initialRejection)) pending = null;
      return { response, data };
    },
  };
}
