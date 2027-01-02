"""Verify result export in Chromium against a local build, with synthetic inference."""
import json
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check_export(browser):
    context = browser.new_context(accept_downloads=True, service_workers='block')
    context.add_init_script("""
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: async (text) => {
                window.copiedMarkdown = text;
                if (window.deferCopy) return new Promise(resolve => { window.finishCopy = resolve; });
                throw new Error('Permission denied');
            } }
        });
    """)
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    requests = []
    submitted = 'Compare two synthetic results\n## Output\n```\n![example](https://example.invalid/plot)'
    answer = 'Synthetic output π\n````\n<img src="example.png">\n````\n## Prompt'

    def reply(route):
        requests.append(route.request.post_data_json)
        frames = [{'text': answer, 'done': True},
                  {'text': '', 'done': True}, {'text': 'Partial output', 'done': False}]
        route.fulfill(content_type='application/x-ndjson',
                      body=json.dumps(frames[len(requests) - 1], ensure_ascii=False) + '\n')

    page.route(ORIGIN + '/api/intent/mini', reply)
    page.goto(ORIGIN + '/intent/mini?checkpoint=sft1000')
    prompt = page.get_by_role('textbox', name='Your prompt')
    prompt.fill(f'  {submitted}  ')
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
    # Literal data must not create extra headings, images or HTML in a Markdown viewer.
    assert f'## Prompt\n\n````\n{submitted}\n````\n\n## Output\n\n`````\n{answer}\n`````\n\nTemperature:' in contents
    assert 'Temperature: 0.6; top-K: 32; max new tokens: 40.' in contents
    assert '/intent/mini?checkpoint=sft1000' in contents
    assert 'Draft for the next run' not in contents
    assert len(requests) == 1
    assert requests[0]['message'] == submitted

    page.evaluate('window.deferCopy = true')
    page.get_by_role('button', name='Copy result as Markdown').click()
    page.wait_for_function('typeof window.finishCopy === "function"')
    assert page.evaluate('window.copiedMarkdown') == contents
    generate.click()
    expect(page.get_by_text('No text returned.', exact=True)).to_be_visible()
    expect(page.get_by_role('status').filter(has_text='Complete')).to_be_visible()
    expect(export).to_be_visible()
    page.evaluate('window.finishCopy()')
    expect(page.get_by_role('region', name='Model response').get_by_role('status')).to_have_text('')
    with page.expect_download() as empty_export:
        export.click()
    assert '## Output\n\n```\n\n```\n\nTemperature: 0.8' in Path(empty_export.value.path()).read_text(encoding='utf-8')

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
