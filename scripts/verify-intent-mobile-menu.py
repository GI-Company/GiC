"""Run with Python Playwright against a local production build on port 3971."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check(browser, width, height):
    mobile = {'width': width, 'height': height}
    context = browser.new_context(viewport=mobile, is_mobile=True, has_touch=True, service_workers='block')
    context.set_default_timeout(10000)
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())

    def availability(route):
        if route.request.method == 'GET':
            route.fulfill(json={'models': ['fast']})
        elif route.request.post_data_json['message'] == 'Incomplete reply':
            route.fulfill(json={'session_id': 'fixture', 'answer': 'Mock reply', 'sources': [None]})
        elif route.request.post_data_json['message'] == 'Uncertain request':
            route.fulfill(status=503, json={'error': 'Quota unavailable'})
        else:
            route.fulfill(json={'answer': 'Local response', 'mode': 'fast', 'session_id': 'fixture'},
                          headers={'X-RateLimit-Remaining': '2', 'X-RateLimit-Limit': '5'})

    context.route(ORIGIN + '/api/intent', availability)
    page = context.new_page()
    page.goto(ORIGIN + '/intent')
    composer = page.get_by_placeholder('Message LooseMouth…')
    opener = page.get_by_role('button', name='Open sessions and settings')
    menu = page.get_by_role('dialog', name='Sessions and settings')
    close = page.get_by_role('button', name='Close menu', exact=True)
    composer.fill('unsent draft')

    def check_closed():
        expect(menu).to_be_hidden()
        expect(opener).to_be_focused()
        expect(opener).to_have_attribute('aria-expanded', 'false')
        expect(composer).to_have_value('unsent draft')

    opener.press('Enter')
    expect(close).to_be_focused()
    expect(menu).to_be_visible()
    expect(menu.get_by_text('5 / 30 days', exact=True)).to_be_visible()
    # Covered controls must be inert, even to programmatic focus.
    composer.focus()
    expect(close).to_be_focused()
    for key in ('Shift+Tab', 'Shift+Tab', 'Tab', 'Tab', 'Tab'):
        page.keyboard.press(key)
        # When Tab moves into browser chrome, the next Tab must re-enter the dialog.
        if not page.evaluate('document.hasFocus()'):
            page.keyboard.press(key)
        if not menu.evaluate('(el) => document.hasFocus() && el.contains(document.activeElement)'):
            raise AssertionError('Keyboard focus escaped the dialog')
    page.keyboard.press('Escape')
    check_closed()

    opener.press('Space')
    expect(close).to_be_focused()
    close.press('Enter')
    check_closed()

    opener.tap()
    expect(menu).to_be_visible()
    menu.get_by_text('Recent sessions', exact=True).tap()
    expect(menu).to_be_visible()
    page.touchscreen.tap(5, height // 2)
    check_closed()

    opener.press('Enter')
    expect(menu).to_be_visible()
    page.set_viewport_size({'width': 1024, 'height': 768})
    expect(menu).to_be_hidden()
    expect(page.get_by_role('complementary', name='Workspace sidebar')).to_be_visible()
    expect(page.get_by_role('heading', name='LooseMouth', exact=True, level=1)).to_be_focused()
    sidebar = page.get_by_role('complementary', name='Workspace sidebar')
    expect(sidebar.get_by_text('Balance unknown', exact=True)).to_be_visible()
    expect(sidebar.get_by_role('meter')).to_have_count(0)
    composer.focus()
    expect(composer).to_be_focused()
    page.set_viewport_size(mobile)
    expect(opener).to_be_visible()
    expect(menu).to_be_hidden()
    expect(composer).to_have_value('unsent draft')
    page.get_by_role('button', name='Send message').click()
    expect(page.get_by_text('Local response', exact=True)).to_be_visible()
    opener.tap()
    expect(menu.get_by_text('2 / 5 left', exact=True)).to_be_visible()
    page.set_viewport_size({'width': 1024, 'height': 768})
    expect(sidebar.get_by_role('meter')).to_have_attribute('aria-valuenow', '2')
    composer.fill('Uncertain request')
    page.get_by_role('button', name='Send message').click()
    expect(page.get_by_text('Quota unavailable', exact=True)).to_be_visible()
    expect(sidebar.get_by_text('Balance unknown', exact=True)).to_be_visible()
    expect(sidebar.get_by_role('meter')).to_have_count(0)
    expect(composer).to_have_value('Uncertain request')
    composer.fill('Incomplete reply')
    page.get_by_role('button', name='Send message').click()
    expect(page.get_by_text('LooseMouth returned an incomplete response.', exact=False)).to_be_visible()
    expect(composer).to_have_value('Incomplete reply')
    expect(sidebar.get_by_role('meter')).to_have_count(0)
    context.close()
    print(f'Passed keyboard, touch, desktop resize and draft checks at {width} × {height}')


def check_changed_plan(browser, failure_status=None):
    context = browser.new_context(service_workers='block')
    context.add_init_script('''localStorage.setItem('gic-loosemouth-session', JSON.stringify({
        access_token:'fixture', refresh_token:'fixture', expires_at:Date.now()/1000+3600,
        user:{id:'local-user'}
    }))''')

    billing_writes = []

    def intercept(route):
        request = route.request
        if request.method == 'POST' and request.url.startswith(ORIGIN + '/api/billing/'):
            billing_writes.append(request.url)
            return route.abort()
        if request.url == ORIGIN + '/api/billing/status':
            if failure_status:
                return route.fulfill(status=failure_status, json={'error': 'Subscription status unavailable.'})
            route.fulfill(json={'authenticated': True, 'tier': 'free', 'limit': 10, 'workbench': 'none'})
        elif request.url == ORIGIN + '/api/intent':
            if request.method == 'GET':
                route.fulfill(json={'models': ['fast']})
            else:
                route.fulfill(json={'answer': 'Test', 'mode': 'fast', 'session_id': 'fixture'},
                              headers={'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '99'})
        elif request.method == 'GET' and request.url.startswith(ORIGIN + '/_next/'):
            route.continue_()
        elif request.url == ORIGIN + '/intent' and request.method == 'GET':
            route.continue_()
        else:
            route.abort()

    context.route('**/*', intercept)
    page = context.new_page()
    page.goto(ORIGIN + '/intent')
    sidebar = page.get_by_role('complementary', name='Workspace sidebar')
    if failure_status:
        message = ('Sign out and sign in again' if failure_status == 401
                   else 'Your workspace plan could not be verified.')
        expect(page.get_by_role('status').filter(has_text=message)).to_be_visible()
        expect(sidebar.get_by_role('meter')).to_have_count(0)
        expect(sidebar.get_by_text('Plan unverified', exact=True)).to_be_visible()
        assert not billing_writes
        context.close()
        return
    expect(sidebar.get_by_text('10 requests / hour')).to_be_visible()
    page.get_by_placeholder('Message LooseMouth…').fill('Local test')
    page.get_by_role('button', name='Send message').click()
    meter = sidebar.get_by_role('meter')
    expect(meter).to_have_attribute('aria-valuemax', '100')
    expect(meter).to_have_attribute('aria-valuenow', '99')
    expect(sidebar.get_by_text('100 requests / hour')).to_be_visible()
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_changed_plan(browser)
            check_changed_plan(browser, failure_status=503)
            check_changed_plan(browser, failure_status=401)
            check(browser, 390, 844)
            check(browser, 320, 568)
        finally:
            browser.close()
