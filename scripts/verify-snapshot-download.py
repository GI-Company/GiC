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


def check(browser, compare=False, paired=False):
    rows = [dict(META, body=BODY)]
    if compare:
        data = json.loads(BODY)
        digest = 'a' * 64
        data['events'].append(dict(data['events'][0], id='import', kind='Instrument import',
                                   payload={'sha256': digest}))
        data['dataset'] = {
            'sourceHash': digest, 'rejected': 1,
            'readings': [dict(index=i, channel=name, unit='V', time=None, value=i)
                         for i, name in enumerate(['X', 'Y'])],
        }
        body = json.dumps(data)
        rows.append(dict(META, id='b2222222-2222-2222-2222-222222222222', slot=2,
                         body=body, sha256=hashlib.sha256(body.encode()).hexdigest()))

        rows.append(dict(META, id='c3333333-3333-3333-3333-333333333333', slot=3, body=BODY))

        if paired:
            rows.pop()
            def add_pairs(data, values):
                readings = data['dataset']['readings']
                for (channel, unit), value in zip([('X · Y', 'V'), ('X', 'Y · V')], values):
                    readings.append(dict(index=len(readings), channel=channel, unit=unit, time=None, value=value))
                readings.append(dict(index=len(readings), channel='default', unit='V', time=None, value=99))
                body = json.dumps(data)
                return dict(body=body, sha256=hashlib.sha256(body.encode()).hexdigest())

            comparison = json.loads(rows[1]['body'])
            comparison['dataset']['labelEncoding'] = 'empty-for-missing'
            comparison['dataset']['readings'][1]['time'] = 0
            rows[1].update(add_pairs(comparison, [20, 30]))
            data['dataset']['readings'] = [
                dict(index=i, channel=name, unit=unit, time=time, value=value)
                for i, (name, unit, value, time) in enumerate([
                    ('Y', 'V', 4, 12), ('X', 'mV', 50, 99), ('X', 'V', 6, None),
                    ('Y', 'V', 6, -3), ('X', 'V', 10, 7)
                ])
            ]
            rows[0].update(add_pairs(data, [10, 15]))

    page = browser.new_page(service_workers='block', viewport={'width': 390, 'height': 844})

    def intercept(route):
        request = route.request
        if request.method != 'GET' or not request.url.startswith(ORIGIN + '/'):
            route.abort()
        elif request.url.startswith(ORIGIN + '/rest/v1/virtual_lab_snapshots?'):
            if 'id=eq.' in request.url:
                route.fulfill(json=[row for row in rows if row['id'] in request.url])
            else:
                route.fulfill(json=[{k: v for k, v in row.items() if k != 'body'} for row in rows])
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
    page.get_by_role('button', name='Open A', exact=True).first.click()
    expect(page.get_by_text('SHA-256 matched', exact=False)).to_be_visible()
    if compare:
        page.get_by_role('button', name='Compare B').first.press('Enter')
        page.get_by_label('Inspect entry').first.select_option('0')
        page.get_by_label('Inspect entry').nth(1).select_option('0')
        expect(page.get_by_text('These two entries have identical recorded payloads.')).to_be_visible()
        coverage = page.get_by_role('region', name='Attached readings')
        if paired:
            saved = page.get_by_role('combobox', name='Saved readings')
            saved.first.press('End')
            saved.last.press('End')
            expect(page.get_by_text('This older snapshot may combine', exact=False)).to_have_count(1)
            expect(coverage).to_contain_text('Comparison skips older series')
            match = coverage.get_by_role('combobox', name='Compare channel and unit')
            expect(match.locator('option')).to_have_text([
                '"Y" · "V"', '"X" · "V"', '"X · Y" · "V"', '"X" · "Y · V"'
            ])
            expect(coverage).to_contain_text('A: 2 samples · Mean 5 · Recorded time: -3 to 12')
            expect(coverage).to_contain_text('B: 1 sample · Mean 1 · Recorded time: 0')
            match.press('ArrowDown')
            expect(coverage).to_contain_text('A: 2 samples · Mean 8 · Recorded time: 7 (1 of 2 timed)')
            expect(coverage).to_contain_text('B: 1 sample · Mean 0 · No time recorded')
            match.press('ArrowDown')
            expect(coverage).to_contain_text('B: 1 sample · Mean 20')
            match.press('End')
            expect(coverage).to_contain_text('B: 1 sample · Mean 30')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.close()
            print('Snapshot comparison matches reordered channels and excludes mismatched units')
            return
        expect(coverage).to_contain_text('A: No readings attached')
        expect(coverage).to_contain_text('B: 2 accepted · 1 rejected')
        expect(coverage).to_contain_text('Statistics exclude rejected rows')
        page.get_by_label('Inspect entry').nth(1).select_option('1')
        expect(page.get_by_text('Choose two entries', exact=False)).to_be_visible()
        expect(coverage).to_be_visible()
        page.get_by_role('button', name='Compare B', exact=True).press('Enter')
        expect(coverage).to_contain_text('B: No readings attached')
        expect(coverage).to_contain_text('A: No readings attached')
        expect(coverage).to_contain_text('Entry comparisons exclude attached readings')
        expect(coverage).not_to_contain_text('Statistics exclude rejected rows')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.close()
        print('Snapshot comparison distinguishes missing and partial data across entry selections')
        return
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
            check(browser, compare=True)
            check(browser, compare=True, paired=True)
