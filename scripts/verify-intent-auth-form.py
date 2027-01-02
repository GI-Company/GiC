"""Exercise email auth against localhost with synthetic, intercepted responses only."""
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check(browser):
    context = browser.new_context(service_workers='block', viewport={'width': 390, 'height': 844})
    pending = []

    def intercept(route):
        request = route.request
        path = urlsplit(request.url).path
        if request.method == 'POST' and path in ('/auth/v1/signup', '/auth/v1/token'):
            pending.append(route)
        elif request.method == 'GET' and request.url.startswith(ORIGIN + '/'):
            route.continue_()
        else:
            route.abort()

    context.route('**/*', intercept)
    page = context.new_page()
    page.goto(ORIGIN + '/intent?signin=1')
    email = page.get_by_label('Email', exact=True)
    password = page.get_by_label('Password', exact=True)
    submit = page.locator('form button[type=submit]')
    modes = page.get_by_role('main').get_by_role('button', pressed=True)
    register = page.get_by_role('button', name='Create account', exact=True)
    google = page.get_by_role('button', name='Continue with Google')
    email.fill('synthetic@example.invalid')
    password.fill('local-only')
    expect(modes).to_have_accessible_name('Sign in')
    register.press('Enter')
    expect(modes).to_have_accessible_name('Create account')
    expect(password).to_have_value('')
    expect(password).to_have_attribute('autocomplete', 'new-password')
    expect(email).to_have_value('synthetic@example.invalid')
    signin = page.get_by_role('button', name='Sign in', exact=True)
    expect(signin).to_have_attribute('aria-pressed', 'false')

    def send(path):
        password.fill('local-only')
        with page.expect_request(lambda req: req.method == 'POST' and urlsplit(req.url).path == path):
            submit.press('Enter')
        for control in (email, password, google, submit, signin, register):
            expect(control).to_be_disabled()
        assert len(pending) == 1
        return pending.pop()

    send('/auth/v1/signup').fulfill(json={})
    notice = page.get_by_role('status').filter(has_text='Account created')
    expect(notice).to_be_visible()
    expect(modes).to_have_accessible_name('Sign in')
    expect(password).to_have_value('')
    expect(password).to_have_attribute('autocomplete', 'current-password')
    email.fill('other@example.invalid')
    expect(notice).to_have_count(0)

    send('/auth/v1/token').fulfill(status=400, json={'message': 'Fixture rejection'})
    expect(page.get_by_role('main').get_by_role('alert')).to_have_text('Fixture rejection')
    expect(submit).to_be_enabled()
    page.clock.install()
    stalled = send('/auth/v1/token')
    page.clock.fast_forward(21000)
    expect(page.get_by_role('main').get_by_role('alert')).to_contain_text('timed out')
    stalled.abort()
    expect(google).to_be_enabled()
    expect(submit).to_be_enabled()
    register.press('Space')
    expect(password).to_have_value('')
    expect(page.get_by_role('main').get_by_role('alert')).to_have_count(0)
    stalled = send('/auth/v1/signup')
    page.clock.fast_forward(21000)
    expect(page.get_by_role('main').get_by_role('alert')).to_contain_text('Check your email')
    stalled.abort()
    expect(submit).to_be_enabled()
    email.fill('new@example.invalid')
    expect(page.get_by_role('main').get_by_role('alert')).to_have_count(0)
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
