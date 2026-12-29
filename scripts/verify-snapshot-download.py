"""Local Chromium check with synthetic snapshots and downloads.

Create app/local-snapshot-check/page.tsx in a disposable checkout:

    import NotebookArchive from '@/components/virtual-lab/NotebookArchive';
    export default function Page() {
      return <NotebookArchive token="offline-fixture" entries={[]} omitted={0} instrument={null} fileHash="" />;
    }

Run Next on 127.0.0.1:3972 with NEXT_PUBLIC_SUPABASE_URL set to that origin.
Do not deploy the fixture page.
"""
import hashlib
import json
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3972'
SNAPSHOT_ID = 'a1111111-1111-1111-1111-111111111111'
STAMP = '2026-12-29T00:00:00Z'
BODY = json.dumps({
    'format': 'gic-notebook-snapshot-v1',
    'project': 'Fixture project',
    'title': 'Portable notebook',
    'events': [{
        'id': 'note', 'kind': 'Research note', 'state': 'UNKNOWN',
        'summary': 'Synthetic measurement · 2 µV', 'time': STAMP, 'payload': {'value': 2},
    }],
}, ensure_ascii=False, separators=(',', ':'))
META = {
    'id': SNAPSHOT_ID, 'project': 'Fixture project', 'title': 'Portable notebook',
    'slot': 1, 'created_at': STAMP, 'sha256': hashlib.sha256(BODY.encode()).hexdigest(),
}


def check(browser):
    page = browser.new_page(service_workers='block', viewport={'width': 390, 'height': 844})

    def intercept(route):
        request = route.request
        if request.method != 'GET' or not request.url.startswith(ORIGIN + '/'):
            route.abort()
        elif request.url.startswith(ORIGIN + '/rest/v1/virtual_lab_snapshots?'):
            rows = [dict(META, body=BODY)] if 'id=eq.' in request.url else [META]
            route.fulfill(json=rows)
        elif request.url == ORIGIN + '/auth/v1/user':
            route.fulfill(json={'id': 'offline-fixture'})
        else:
            route.continue_()

    page.route('**/*', intercept)
    page.add_init_script("""localStorage.setItem('gic-loosemouth-session',
        JSON.stringify({access_token: 'offline-fixture', expires_at: Date.now() / 1000 + 3600}));""")
    page.goto(ORIGIN + '/local-snapshot-check', wait_until='networkidle')
    page.get_by_role('button', name='Open project history').click()
    expect(page.get_by_text('History refreshed.', exact=True)).to_be_visible()
    page.get_by_role('button', name='Open A', exact=True).click()
    expect(page.get_by_text('SHA-256 matched', exact=False)).to_be_visible()
    download = page.get_by_role('button', name='Download JSON')
    fallback = page.get_by_role('textbox', name='Copy snapshot JSON')
    page.evaluate("""() => {
        const create = URL.createObjectURL;
        URL.createObjectURL = function () {
            URL.createObjectURL = create;
            throw new Error('Object URL unavailable');
        };
    }""")
    download.click()
    expect(fallback).to_have_value(BODY)
    expect(fallback).to_have_attribute('readonly', '')
    page.get_by_role('button', name='Refresh history').click()
    expect(fallback).to_have_count(0)
    page.get_by_role('button', name='Open A', exact=True).click()
    page.evaluate("""() => {
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            HTMLAnchorElement.prototype.click = click;
            throw new Error('Download unavailable');
        };
    }""")
    download.click()
    expect(fallback).to_have_value(BODY)
    with page.expect_download() as saved:
        download.click()
    assert Path(saved.value.path()).read_bytes() == BODY.encode()
    expect(fallback).to_have_count(0)
    page.evaluate("""() => {
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            HTMLAnchorElement.prototype.click = click;
        };
    }""")
    download.click()
    expect(fallback).to_have_count(0)
    manual = page.get_by_role('button', name='Copy JSON manually')
    manual.click()
    expect(manual).to_have_attribute('aria-expanded', 'true')
    expect(fallback).to_have_value(BODY)
    manual.click()
    expect(fallback).to_have_count(0)
    page.close()
    print('Snapshot copy survives synchronous and silent download failures and clears on refresh and retry')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH')) as browser:
            check(browser)
