"""Run like verify-notebook-privacy.py against local Next dev on port 3972."""
import os
import runpy
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

fixtures = runpy.run_path(str(Path(__file__).with_name('verify-notebook-privacy.py')))


def check(browser):
    page = browser.new_page(service_workers='block', viewport=dict(width=320, height=568))
    page.route('**/*', fixtures['intercept'])
    page.add_init_script("""localStorage.setItem('gic-loosemouth-session', JSON.stringify({
        access_token:'alice-first', expires_at:Date.now()/1000+3600
    }))""")
    page.goto(fixtures['origin'] + '/virtual-lab/demo', wait_until='networkidle', timeout=90000)
    page.get_by_role('button', name='Workspace navigation').first.click()
    page.get_by_role('button', name='File analysis').first.click()
    page.get_by_label('Select numeric dataset').set_input_files(dict(
        name='readings.csv', mimeType='text/csv',
        buffer=b'channel,value\na,1000001\na,1000003\nb,-1.2345678901234567e-100\nc,-0'
    ))
    selector = page.get_by_label('Inspect channel and unit')
    expect(selector).to_be_visible()
    stats = page.locator('dl[aria-label="Series statistics"]')
    expect(stats).to_be_visible()
    expect(stats.locator('dd')).to_have_text(['2', '1000001', '1000003', '1000002', '1'])
    selector.select_option(index=1)
    expect(stats.locator('dd')).to_have_text(['1'] + ['-1.2345678901234567e-100'] * 3 + ['0'])
    for width in [320, 768, 1280]:
        page.set_viewport_size(dict(width=width, height=800))
        for item in stats.locator('dt, dd').all():
            expect(item).to_be_visible()
            assert item.evaluate('(el) => el.scrollWidth <= el.clientWidth'), (width, item.inner_text())
    selector.select_option(index=2)
    expect(stats.locator('dd')).to_have_text(['1', '-0', '-0', '-0', '0'])


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
