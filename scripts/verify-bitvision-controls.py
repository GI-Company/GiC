"""Check episode controls with a simulated runtime.

From the repo root, serve public with python -m http.server 3972 --bind 127.0.0.1
--directory public, then run this script with Playwright and Chromium installed.
"""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3972'
RUNTIME = """
window.pending = [];
window.ort = {
  env: {wasm: {}},
  Tensor: class {},
  InferenceSession: {create: async () => ({
    run: () => new Promise((resolve, reject) => window.pending.push({resolve, reject}))
  })}
};
window.finishPolicy = (index) => window.pending[index].resolve({
  focus_logits: {data: [1]},
  action_mean: {data: [0, 0, 0, 0, 0, 0]},
  value: {data: [1]}
});
"""
FRAME_CLOCK = """
const frames = [];
let time = 0;
window.requestAnimationFrame = (callback) => frames.push(callback);
window.advanceFrame = () => {
  time += 500;
  for (const callback of frames.splice(0)) callback(time);
};
"""


def check(browser):
    page = browser.new_page(viewport=dict(width=1024, height=768), service_workers='block')
    page.add_init_script(FRAME_CLOCK)

    def route(request_route):
        url = request_route.request.url
        if url.startswith('https://cdn.jsdelivr.net/') and url.endswith('/ort.webgpu.min.js'):
            return request_route.fulfill(content_type='application/javascript', body=RUNTIME)
        if url.endswith('/bitvision_cell_v02_update500_fp32.onnx'):
            return request_route.fulfill(content_type='application/octet-stream', body=b'fixture')
        if request_route.request.method == 'GET' and url.startswith(ORIGIN + '/'):
            return request_route.continue_()
        return request_route.abort()

    page.route('**/*', route)
    page.goto(ORIGIN + '/bitvision-cell-live.html')
    expect(page.locator('#backend')).to_have_text('WebGPU inference')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 1
    page.get_by_role('button', name='Reset').dispatch_event('click')
    expect(page.locator('#epText')).to_have_text('Episode 2')
    page.evaluate('window.finishPolicy(0)')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 2
    expect(page.locator('#stepText')).to_have_text('Step 0 / 100')

    page.get_by_role('button', name='Pause').dispatch_event('click')
    page.get_by_role('button', name='Play').dispatch_event('click')
    page.evaluate('window.finishPolicy(1)')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 3
    expect(page.locator('#stepText')).to_have_text('Step 0 / 100')

    page.get_by_role('button', name='Reset').dispatch_event('click')
    page.evaluate("window.pending[2].reject(new Error('fixture stale failure'))")
    expect(page.locator('#event')).to_have_text('checkpoint evaluating new infection')
    expect(page.locator('#backend')).to_have_text('WebGPU inference')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 4
    expect(page.get_by_role('button', name='Pause')).to_be_visible()
    expect(page.locator('#stepText')).to_have_text('Step 0 / 100')

    page.evaluate('window.finishPolicy(3)')
    expect(page.locator('#stepText')).to_have_text('Step 1 / 100')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 5
    page.evaluate("window.pending[4].reject(new Error('fixture current failure'))")
    expect(page.locator('#backend')).to_have_text('runtime error')
    expect(page.locator('#play')).to_have_text('Play')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 5
    page.get_by_role('button', name='Play').dispatch_event('click')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 6
    page.get_by_role('button', name='Pause').dispatch_event('click')
    page.evaluate('window.finishPolicy(5)')
    expect(page.locator('#backend')).to_have_text('WebGPU inference')
    expect(page.locator('#stepText')).to_have_text('Step 1 / 100')

    page.get_by_role('button', name='Play').dispatch_event('click')
    page.evaluate('window.advanceFrame()')
    assert page.evaluate('window.pending.length') == 7
    page.evaluate('window.finishPolicy(6)')
    expect(page.locator('#stepText')).to_have_text('Step 2 / 100')
    print('PASS stale results are discarded and playback recovers from a current error')


if __name__ == '__main__':
    with sync_playwright() as playground:
        with playground.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH')) as browser:
            check(browser)
