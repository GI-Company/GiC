"""Run against local Next dev on port 3972 with NEXT_PUBLIC_SUPABASE_URL
set to http://127.0.0.1:3972. All sessions and API responses are synthetic.
"""
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

origin = 'http://127.0.0.1:3972'


def intercept(route):
    request = route.request
    path = urlsplit(request.url).path
    if not request.url.startswith(origin + '/'):
        return route.abort()
    if path == '/api/virtual-lab':
        account = request.headers['authorization'].split()[-1].split('-')[0]
        if account == 'free':
            return route.fulfill(status=403, json={})
        return route.fulfill(json=dict(authorized=True, tier='paid', accountId=account))
    if path == '/rest/v1/loosemouth_user_preferences':
        return route.fulfill(json=[dict(data_collection_enabled=True)])
    if request.method != 'GET' or path.startswith(('/rest/', '/api/')):
        return route.abort()
    route.continue_()


def check(browser):
    page = browser.new_page(service_workers='block', viewport=dict(width=390, height=844))
    page.route('**/*', intercept)
    page.add_init_script("""
        window.starts = 0;
        window.posthog = {start_session_recording: () => window.starts++};
        window.rotate = token => {
            localStorage.setItem('gic-loosemouth-session', JSON.stringify({
                access_token:token, expires_at:Date.now()/1000 + 3600
            }));
            window.dispatchEvent(new Event('gic-session-change'));
        };
        window.rotate('alice-first');
    """)
    page.goto(origin + '/virtual-lab/demo', wait_until='networkidle', timeout=90000)
    page.wait_for_function('window.starts > 0', timeout=10000)
    page.get_by_role('button', name='Workspace navigation').first.click()
    page.get_by_role('button', name='Evidence notebook').first.click()
    note = page.get_by_role('textbox', name='Research note', exact=True)
    note.fill('unsaved')
    page.evaluate('window.starts = 0')
    for token in ['alice-next', 'bob-next', 'free-next']:
        with page.expect_response(lambda r: r.url == origin + '/api/virtual-lab'):
            page.evaluate('t => window.rotate(t)', token)
        expect(page.get_by_text('Checking your GIC session', exact=False)).to_have_count(0)
        if token.startswith('alice'):
            expect(note).to_have_value('unsaved')
        else:
            expect(note).to_have_count(0)
        if token.startswith('bob'):
            page.get_by_role('button', name='Workspace navigation').first.click()
            page.get_by_role('button', name='Evidence notebook').first.click()
            expect(note).to_have_value('')
        if token.startswith('free'):
            expect(page.get_by_text('GIC Free access', exact=True).first).to_be_visible()
        starts = page.evaluate('window.starts')
        assert starts == 0, f'{token} started recording {starts} times'


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
