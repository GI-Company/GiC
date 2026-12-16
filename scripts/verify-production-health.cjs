// Exercise the actual workflow against offline responses, including retry and failure paths.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const workflow = readFileSync(require('node:path').join(__dirname, '../.github/workflows/production-health.yml'), 'utf8');
const script = workflow.split('run: |\n')[1].replace(/^          /gm, '');
const probes = script.slice(0, script.indexOf('check https://globalintentcompany.space/')) +
  script.slice(script.indexOf('check "$origin/api/intent"'));
const fixtures = `
sleep() { :; }
curl() {
  local url="\${!#}" status=200
  while [[ "$1" != --output ]]; do shift; done
  if [[ "$url" == */intent ]]; then
    printf '%s' "$CHAT" >"$2"
  else
    status="$CODE"
    printf '%s' "$RESEARCH" >"$2"
  fi
  echo "$status $url 0.001"
}
`;

test('anonymous API probes require a usable chat model and a protected research endpoint', () => {
  assert.ok(probes.includes('check "$origin/api/research-agents"'));
  for (const [overrides, expected] of [
    [{}, 0],
    [{CHAT:'{"authenticated":false,"models":[]}'}, 1],
    [{CHAT:'<html>not JSON</html>'}, 1],
    [{CHAT:'{"authenticated":true,"models":["fast"]}'}, 1],
    [{CODE:'200'}, 1],
    [{RESEARCH:'{"error":"fixture-private","agents":[]}'}, 1],
    [{RESEARCH:''}, 1],
  ]) {
    const result = spawnSync('bash', ['-c', fixtures + probes], {
      encoding: 'utf8',
      env: {PATH:process.env.PATH, CHAT:'{"authenticated":false,"models":["fast"]}', CODE:'401', RESEARCH:'{"error":"fixture-private"}', ...overrides},
    });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private/);
  }
});
