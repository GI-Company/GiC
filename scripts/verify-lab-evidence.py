"""Run with Python Playwright against a local production build on port 3971."""
import json
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def pause_next_digest(page, skip=0):
    # Delay delivery of a real digest so edits can arrive before completion.
    page.evaluate("""skip => {
        const api = crypto.subtle;
        const original = api.digest.bind(api);
        const gate = new Promise(resolve => { window.releaseDigest = resolve; });
        window.pendingDigest = null;
        api.digest = (...args) => {
            if (skip-- > 0) return original(...args);
            api.digest = original;
            window.pendingDigest = original(...args).then(async bytes => {
                await gate;
                return bytes;
            });
            return window.pendingDigest;
        };
    }""", skip)


def finish_digest(page):
    page.evaluate('async () => { window.releaseDigest(); await window.pendingDigest; }')
    page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')


def check(browser):
    page = browser.new_page(viewport={'width': 390, 'height': 844}, service_workers='block')
    page.route('**/*', lambda r: r.continue_() if (
        r.request.method == 'GET' and r.request.url.startswith(ORIGIN + '/')
    ) else r.abort())
    page.goto(ORIGIN + '/virtual-lab/free', wait_until='networkidle')
    run = page.get_by_role('button', name='Run free simulation')
    verify = page.get_by_role('button', name='Recalculate & verify')
    export = page.get_by_role('button', name='Evidence JSON')
    duration = page.get_by_label('Duration in hours')
    initial = duration.input_value()
    edited = '2' if initial != '2' else '3'

    pause_next_digest(page)
    run.click()
    page.wait_for_function('!!window.pendingDigest')
    duration.fill(edited)
    finish_digest(page)
    expect(run).to_be_enabled()
    expect(export).to_have_count(0)
    expect(page.get_by_role('button', name='Report Markdown')).to_have_count(0)

    run.click()
    with page.expect_download() as download:
        export.click()
    evidence_text = download.value.path().read_text(encoding='utf-8')
    bundle = json.loads(evidence_text)
    if bundle['payload']['protocol']['duration'] != int(edited):
        raise AssertionError('Export does not match the current input')
    with page.expect_download() as report:
        page.get_by_role('button', name='Report Markdown').click()
    markdown = report.value.path().read_text(encoding='utf-8')
    sections = markdown.split('\n\n')
    if sections[-4:-1] != [
        '## Match this report to Evidence JSON',
        f"Model: `{bundle['payload']['model']}`",
        f"Payload SHA-256: `{bundle['sha256']}`",
    ]:
        raise AssertionError('Markdown must identify the model and matching JSON payload')
    if f'**SIMULATED** · {edited} hours ·' not in markdown:
        raise AssertionError('Report does not match the exported protocol')

    # Fail each download stage once. Both formats must remain available locally.
    page.evaluate("""() => {
        const create = URL.createObjectURL;
        URL.createObjectURL = function () {
            URL.createObjectURL = create;
            throw new Error('Object URLs unavailable');
        };
    }""")
    export.click()
    fallback = page.get_by_role('textbox', name='Copy export text')
    expect(fallback).to_be_visible()
    if fallback.input_value() != evidence_text:
        raise AssertionError('Fallback JSON differs from the downloaded evidence')
    page.evaluate("""() => {
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            HTMLAnchorElement.prototype.click = click;
            throw new Error('Download blocked');
        };
    }""")
    page.get_by_role('button', name='Report Markdown').click()
    if fallback.input_value() != markdown:
        raise AssertionError('Fallback Markdown differs from the downloaded report')
    expect(page.locator('a[download="virtual-lab-free-report.md"]')).to_have_count(0)
    with page.expect_download() as retry:
        export.click()
    expect(fallback).to_have_count(0)
    if retry.value.path().read_text(encoding='utf-8') != evidence_text:
        raise AssertionError('Retry changed the evidence')

    pause_next_digest(page)
    verify.click()
    page.wait_for_function('!!window.pendingDigest')
    expect(verify).to_be_disabled()
    # A fresh run must discard pending verification even with identical inputs.
    run.click()
    expect(export).to_be_visible()
    expect(verify).to_be_enabled()
    finish_digest(page)
    matched = page.get_by_text('Local payload matches hash', exact=True)
    expect(matched).to_have_count(0)
    page.evaluate("""() => {
        const api = crypto.subtle;
        const original = api.digest.bind(api);
        api.digest = async () => {
            api.digest = original;
            throw new Error('Test unavailable digest');
        };
    }""")
    verify.click()
    expect(page.get_by_text('Verification unavailable. Please try again.')).to_be_visible()
    expect(page.get_by_text('Hash mismatch', exact=True)).to_have_count(0)
    verify.click()
    expect(matched).to_be_visible()
    print('Stale results discarded, export matched inputs and verification stayed with its own run')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
