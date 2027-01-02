"""Run like verify-notebook-privacy.py against local Next dev on port 3972."""
import os
import runpy
from hashlib import sha256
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
    navigation = page.get_by_role('button', name='Workspace navigation').first
    navigation.press('Enter')
    page.get_by_role('navigation', name='VirtualLab scientific workspaces').get_by_role(
        'button', name='File analysis'
    ).press('Enter')
    expect(page.get_by_role('heading', name='Local instrument data analysis')).to_be_focused()
    expect(navigation).to_have_attribute('aria-expanded', 'false')
    expect(page.get_by_role('main')).to_have_count(1)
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

    digest = page.get_by_text('SHA-256:', exact=False)
    previous_digest = digest.inner_text()
    upload = page.get_by_label('Select numeric dataset')
    upload.set_input_files(dict(name='invalid.csv', mimeType='text/csv',
                                buffer=b'channel,value\na,invalid'))
    alert = page.get_by_role('alert').filter(has_text='No valid')
    expect(alert).to_be_visible()
    expect(selector).to_have_value('2')
    expect(stats.locator('dd')).to_have_text(['1', '-0', '-0', '-0', '0'])
    expect(digest).to_have_text(previous_digest)
    expect(alert).to_contain_text('Previous dataset still shown.')
    page.evaluate('''() => {
        const uuid = crypto.randomUUID;
        crypto.randomUUID = () => {
            crypto.randomUUID = uuid;
            throw new Error('Notebook entry failed.');
        };
    }''')
    upload.set_input_files(dict(name='unrecorded.csv', mimeType='text/csv',
                                buffer=b'channel,value\nx,6'))
    expect(page.get_by_role('alert').filter(has_text='Notebook entry failed.')).to_contain_text(
        'Previous dataset still shown.'
    )
    expect(selector).to_have_value('2')
    expect(digest).to_have_text(previous_digest)
    upload.set_input_files(dict(name='replacement.csv', mimeType='text/csv',
                                buffer=b'channel,value\nx,8\nx,10'))
    expect(stats.locator('dd')).to_have_text(['2', '8', '10', '9', '1'])
    expect(selector).to_have_value('0')
    expect(digest).not_to_have_text(previous_digest)
    expect(page.get_by_role('alert').filter(has_text='Previous dataset still shown.')).to_have_count(0)
    page.get_by_role('button', name='Remove dataset from inspector').click()
    expect(upload).to_be_focused()
    expect(stats).to_have_count(0)
    expect(selector).to_have_count(0)
    expect(digest).to_have_count(0)
    expect(page.get_by_text('replacement.csv', exact=True)).to_have_count(0)
    next_csv = b'channel,value,time\ny,12,0\ny,1e-999,1\ny,40,-1e-500\ny,16,3'
    upload.set_input_files(dict(name='next.csv', mimeType='text/csv', buffer=next_csv))
    expect(stats.locator('dd')).to_have_text(['2', '12', '16', '14', '2'])
    expect(page.get_by_text('next.csv · 2 parsed readings · 2 rejected · CSV', exact=True)).to_be_visible()
    summary = page.get_by_text('Why were records rejected?', exact=True)
    summary.press('Enter')
    expect(page.get_by_text('Record 2 — Supply a numeric measurement within range.', exact=True)).to_be_visible()
    expect(page.get_by_text('Record 3 — Supply a numeric time within range or leave it blank.', exact=True)).to_be_visible()
    expect(digest).to_have_text('SHA-256: ' + sha256(next_csv).hexdigest())
    upload.set_input_files(dict(name='clean.csv', mimeType='text/csv', buffer=b'value\n1'))
    expect(page.get_by_text('clean.csv', exact=True)).to_be_visible()
    expect(summary).to_have_count(0)
    # A delimiter in either field must not make different series look identical.
    upload.set_input_files(dict(name='labels.csv', mimeType='text/csv', buffer=(
        'channel,unit,value\nX · Y,V,1\nX,Y · V,9\n"X\nY",V,12\nX Y,V,14'
    ).encode()))
    options = selector.get_by_role('option')
    expect(options).to_have_count(4)
    labels = ['"X · Y" · "V"', '"X" · "Y · V"', r'"X\nY" · "V"', '"X Y" · "V"']
    for index, (label, value) in enumerate(zip(labels, ['1', '9', '12', '14'])):
        expect(options.nth(index)).to_have_accessible_name(label, timeout=3000)
        selector.select_option(label=label)
        expect(page.locator('figure figcaption').filter(has_text='source UNKNOWN')).to_contain_text(label)
        expect(page.get_by_role('img', name='Imported series ' + label)).to_be_visible()
        expect(stats.locator('dd')).to_have_text(['1', value, value, value, '0'])
    upload.set_input_files(dict(name='missing.csv', mimeType='text/csv',
                                buffer=b'channel,unit,value\n,,1\ndefault,unspecified,99'))
    expect(options).to_have_count(2)
    expect(options.first).to_have_accessible_name('No channel · No unit')
    expect(options.last).to_have_accessible_name('"default" · "unspecified"')
    expect(stats.locator('dd')).to_have_text(['1', '1', '1', '1', '0'])
    selector.press('ArrowDown')
    expect(stats.locator('dd')).to_have_text(['1', '99', '99', '99', '0'])
    page.get_by_role('button', name='Back to overview').press('Enter')
    expect(page.get_by_role('heading', name='Research overview')).to_be_focused()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
