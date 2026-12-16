export type ResearchAgentChoice = 'auto' | 'intent_r' | 'bitvision' | 'plm';
type ResearchTurn = {
  role: 'user' | 'assistant';
  text: string;
  researchAgent?: ResearchAgentChoice | 'off';
};

export function sendResearchMessage(agent: ResearchAgentChoice, token: string, turns: ResearchTurn[], text: string) {
  if (!token) throw new Error('Sign in to use research assistants.');
  const messages = [{ role: 'user', content: text }];
  const encode = () => JSON.stringify({ agent, messages });
  const encoder = new TextEncoder();
  // Only include complete, contiguous exchanges from this agent. Restored
  // history lacks provider provenance and must stay out of external requests.
  for (let i = turns.length - 2; i >= 0 && messages.length < 11; i -= 2) {
    const pair = turns.slice(i, i + 2);
    if (pair[0].role !== 'user' || pair[1].role !== 'assistant' ||
        pair.some(turn => turn.researchAgent !== agent || !turn.text.trim())) break;
    messages.unshift(...pair.map(turn => ({ role: turn.role, content: turn.text.slice(0, 4000) })));
    if (encoder.encode(encode()).length > 48_000) {
      messages.splice(0, 2);
      break;
    }
  }
  return fetch('/api/research-agents', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: encode(),
  });
}
