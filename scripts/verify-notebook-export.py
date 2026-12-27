"""Local-only Playwright test. In a disposable copy with dependencies installed,
create app/local-check/page.tsx with these two lines, then run Next dev on
127.0.0.1:3972. Never deploy the fixture.

import ScientificCockpit from '@/components/virtual-lab/ScientificCockpit';
export default function Page(){return <ScientificCockpit activeTab="notebook" accessToken="offline-fixture"/>}
"""
import hashlib
import json
import os
import runpy
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

helpers = runpy.run_path(str(Path(__file__).with_name('verify-lab-evidence.py')))
origin = 'http://127.0.0.1:3972'


def check(browser):
    page = browser.new_page(viewport={'width': 390, 'height': 844}, service_workers='block')
    page.route('**/*', lambda r: r.continue_() if (
        r.request.method == 'GET' and r.request.url.startswith(origin + '/')
        and not r.request.url.startswith(origin + '/api/')
    ) else r.abort())
    page.goto(origin + '/local-check', wait_until='networkidle', timeout=60000)
    export = page.get_by_role('button', name='Export with SHA-256')
    digest = page.get_by_text('Export SHA-256:')
    page.evaluate("""() => {
        window.downloadClicks = 0;
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download) window.downloadClicks++;
            return click.call(this);
        };
    }""")

    def note(value):
        page.get_by_role('textbox', name='Research note', exact=True).fill(value)
        page.get_by_role('button', name='Add note').click()

    ledger = page.get_by_role('button', name='Export session as hash-linked ledger')
    clear = page.get_by_role('button', name='Clear session')
    instruments = page.get_by_role('tab', name='Instrument analysis')
    notebook = page.get_by_role('tab', name='Evidence notebook')
    # Sibling key collisions used to strand stale archives on notebook updates.
    archive = page.get_by_role('region', name='Saved research')
    expect(archive).to_have_count(1)
    note('first')
    note('second')
    expect(archive).to_have_count(1)
    clear.click()
    expect(archive).to_have_count(1)
    expect(export).to_be_disabled()

    dataset = page.get_by_label('Select numeric dataset')
    sample = {'name': 'sensor.csv', 'mimeType': 'text/csv', 'buffer': b'value,unit\n12,mV'}
    page.get_by_role('tab', name='Virtual mass spec').click()
    calculate = page.get_by_role('button', name='Calculate', exact=True)
    spectrum = page.get_by_role('button', name='Export spectrum')
    formula = page.get_by_label('CHNO formula')
    charge = page.get_by_label('Positive charge')
    calculate.click()
    expect(spectrum).to_be_visible()
    page.get_by_role('button', name='Glucose', exact=False).click()
    expect(spectrum).to_have_count(0)
    expect(page.get_by_text('Monoisotopic m/z', exact=True)).to_have_count(0)
    calculate.click()
    charge.select_option('2')
    expect(spectrum).to_have_count(0)
    calculate.click()
    with page.expect_download() as saved_spectrum:
        spectrum.click()
    result = json.loads(Path(saved_spectrum.value.path()).read_bytes())
    assert (result['formula'], result['charge']) == ('C6H12O6', 2)
    formula.fill('NaCl')
    calculate.click()
    expect(page.get_by_text('Only C, H, N and O are supported.')).to_be_visible()
    expect(spectrum).to_have_count(0)
    formula.fill('C6H12O6')
    expect(page.get_by_text('Only C, H, N and O are supported.')).to_have_count(0)
    expect(spectrum).to_be_visible()
    formula.fill('H2O')
    expect(spectrum).to_have_count(0)
    notebook.click()
    expect(page.get_by_text('Isotope envelope', exact=True)).to_have_count(3)
    clear.click()
    page.evaluate('window.downloadClicks = 0')

    instruments.click()
    helpers['pause_next_digest'](page)
    dataset.set_input_files(sample)
    page.wait_for_function('!!window.pendingDigest')
    notebook.click()
    clear.click()
    note('fresh')
    helpers['finish_digest'](page)
    expect(page.get_by_text('Instrument import', exact=False)).to_have_count(0)
    with page.expect_download() as fresh:
        export.click()
    fresh_file = json.loads(Path(fresh.value.path()).read_bytes())
    assert [e['summary'] for e in fresh_file['payload']['events']] == ['fresh']
    page.evaluate('window.downloadClicks = 0')
    instruments.click()
    expect(page.get_by_label('Inspect channel and unit')).to_have_count(0)
    dataset.set_input_files(sample)
    expect(page.get_by_label('Inspect channel and unit')).to_be_visible()
    notebook.click()
    expect(page.get_by_text('Instrument import', exact=True)).to_have_count(1)
    expect(page.get_by_text('fresh', exact=True)).to_be_visible()
    clear.click()

    optics = page.get_by_role('tab', name='Optical cockpit')
    generate = page.get_by_role('button', name='Generate simulated frame')
    optics.click()
    helpers['pause_next_digest'](page)
    generate.click()
    page.wait_for_function('!!window.pendingDigest')
    notebook.click()
    clear.click()
    note('after frame')
    helpers['finish_digest'](page)
    optics.click()
    expect(generate).to_be_enabled()
    notebook.click()
    expect(page.get_by_text('Generated a synthetic optical frame')).to_have_count(0)
    expect(page.get_by_text('after frame', exact=True)).to_be_visible()
    optics.click()
    generate.click()
    notebook.click()
    expect(page.get_by_text('Generated a synthetic optical frame')).to_have_count(1)
    clear.click()

    # Each entry needs two digests to build the ledger and two to verify it.
    for action, skip in [('clear', 3), ('edit', 0), ('edit', 3)]:
        note('private')
        helpers['pause_next_digest'](page, skip=skip)
        ledger.click()
        page.wait_for_function('!!window.pendingDigest')
        if action == 'clear':
            clear.click()
        else:
            note('changed')
        helpers['finish_digest'](page)
        if action == 'edit':
            expect(ledger).to_be_enabled()
        assert page.evaluate('window.downloadClicks') == 0, 'Stale ledger download after ' + action
        expect(page.get_by_text('CHECKSUMS_MATCH')).to_have_count(0)
        expect(page.get_by_text('Inspect artifacts, chain and root')).to_have_count(0)
        clear.click()

    note('current')
    with page.expect_download() as saved:
        ledger.click()
    data = json.loads(Path(saved.value.path()).read_bytes())
    assert [json.loads(a['content'])['summary'] for a in data['artifacts']] == ['current']
    expect(page.get_by_text('CHECKSUMS_MATCH')).to_be_visible()
    note('changed')
    expect(page.get_by_text('CHECKSUMS_MATCH')).to_have_count(0)
    page.get_by_label('Verify a saved ledger').set_input_files(saved.value.path())
    expect(page.get_by_text('CHECKSUMS_MATCH')).to_be_visible()
    note('another change')
    expect(page.get_by_text('CHECKSUMS_MATCH')).to_be_visible()
    clear.click()
    page.evaluate('window.downloadClicks = 0')
    for i in range(200):
        note('sample ' + str(i))
    warning = page.get_by_role('status').filter(has_text='Notebook full')
    expect(warning).to_contain_text('oldest')
    instruments.click()
    expect(warning).to_be_visible()
    notebook.click()
    note('sample 200')
    expect(warning).to_contain_text('Earlier entries omitted: 1')
    with page.expect_download() as download:
        export.click()
    full = json.loads(Path(download.value.path()).read_bytes())
    saved = full['payload']
    raw = json.dumps(saved, separators=(',', ':')).encode()
    assert hashlib.sha256(raw).hexdigest() == full['sha256']
    assert [e['summary'] for e in saved['events']] == ['sample ' + str(i) for i in range(1, 201)]
    assert 'Earlier entries omitted: 1' in saved['source_notice']
    clear.click()
    expect(warning).to_have_count(0)
    print('Notebook limit, omission notice, retained order and reset passed')
    page.evaluate('window.downloadClicks = 0')
    note('old')
    for action in ['clear', 'edit']:
        helpers['pause_next_digest'](page)
        export.click()
        page.wait_for_function('!!window.pendingDigest')
        if action == 'clear':
            page.get_by_role('button', name='Clear session').click()
        else:
            note('updated')
        helpers['finish_digest'](page)
        assert page.evaluate('window.downloadClicks') == 0, 'Stale download after ' + action
        expect(digest).to_have_count(0)
        if action == 'clear':
            note('new')

    with page.expect_download() as download:
        export.click()
    bundle = json.loads(Path(download.value.path()).read_bytes())
    assert [e['summary'] for e in bundle['payload']['events']] == ['new', 'updated']
    raw = json.dumps(bundle['payload'], separators=(',', ':')).encode()
    assert hashlib.sha256(raw).hexdigest() == bundle['sha256']
    expect(digest).to_contain_text(bundle['sha256'])
    page.evaluate("() => { HTMLAnchorElement.prototype.click = () => {} }")
    note('manual save')
    export.click()
    page.get_by_text('If the download', exact=False).click()
    fallback = page.get_by_role('textbox', name='Notebook JSON', exact=True)
    manual = json.loads(fallback.input_value())
    assert manual['payload']['events'][-1]['summary'] == 'manual save'
    expect(digest).to_contain_text(manual['sha256'])
    page.evaluate("() => { URL.createObjectURL = () => { throw Error('unavailable') } }")
    export.click()
    expect(page.get_by_role('alert').filter(has_text='notebook')).to_be_visible()
    expect(digest).to_have_count(0)
    expect(fallback).to_have_count(0)
    print('Clear, edit, current download, SHA-256 and download failure passed')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
