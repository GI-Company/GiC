"""Verify result export in Chromium against a local build, with synthetic inference."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check_export(browser):
    context = browser.new_context(accept_downloads=True, service_workers='block')
    context.add_init_script("""
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: async () => { throw new Error('Permission denied'); } }
        });
    """)
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    requests = []

    def reply(route):
        requests.append(route.request.post_data_json)
        done = len(requests) == 1
        route.fulfill(content_type='application/x-ndjson',
                      body='{"text":"Synthetic output π","done":' + str(done).lower() + '}\n')

    page.route(ORIGIN + '/api/intent/mini', reply)
    page.goto(ORIGIN + '/intent/mini?checkpoint=sft1000')
    prompt = page.get_by_role('textbox', name='Your prompt')
    prompt.fill('Compare two synthetic results')
    page.get_by_label('Temperature').fill('0.60')
    page.get_by_label('Top-K').fill('32')
    page.get_by_label('Maximum new tokens').fill('40')
    generate = page.get_by_role('button', name='Generate', exact=True)
    generate.click()
    expect(page.get_by_role('status').filter(has_text='Complete')).to_be_visible()
    page.get_by_role('button', name='Copy result as Markdown').click()
    expect(page.get_by_role('status').filter(has_text='Clipboard unavailable')).to_be_visible()

    # Editing the next run must leave the previous run's export intact.
    prompt.fill('Draft for the next run')
    page.get_by_label('Temperature').fill('0.80')
    page.get_by_label('Top-K').fill('60')
    page.get_by_label('Maximum new tokens').fill('80')
    export = page.get_by_role('button', name='Download result as Markdown')
    expect(export).to_be_visible(timeout=2000)
    with page.expect_download() as pending:
        export.click()
    download = pending.value
    assert download.suggested_filename == 'gic-intent-sft1000.md'
    contents = Path(download.path()).read_text(encoding='utf-8')
    assert '## Prompt\n\nCompare two synthetic results\n\n## Output\n\nSynthetic output π' in contents
    assert 'Temperature: 0.6; top-K: 32; max new tokens: 40.' in contents
    assert '/intent/mini?checkpoint=sft1000' in contents
    assert 'Draft for the next run' not in contents
    assert len(requests) == 1

    generate.click()
    expect(page.get_by_role('alert').filter(has_text='stream ended before completion')).to_be_visible()
    expect(export).to_have_count(0)
    expect(page.get_by_role('button', name='Copy result as Markdown')).to_have_count(0)
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_export(browser)
        finally:
            browser.close()
    print('Passed local Markdown download with clipboard denied and incomplete-stream checks')
