"""Read-only product smoke checks using an isolated, entitled test account."""
import os
import sys

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'https://www.globalintentcompany.space'
AUTH = 'https://geksacqthxorbnrygxul.supabase.co'
TOKEN = AUTH + '/auth/v1/token?grant_type=password'
LOGOUT = AUTH + '/auth/v1/logout'


def permits(request):
    url, method = request.url, request.method
    if method in ('GET', 'HEAD'):
        return url.startswith((ORIGIN + '/', AUTH + '/'))
    if url not in (TOKEN, LOGOUT):
        return False
    if method == 'OPTIONS':
        return (request.headers.get('origin') == ORIGIN
                and request.headers.get('access-control-request-method') == 'POST')
    return method == 'POST'


def check(page, email, password):
    page.set_default_timeout(15000)
    stage = 'open sign-in'
    signed_in = None
    signed_out = False

    def track_session(response):
        nonlocal signed_in
        if response.url == TOKEN and response.request.method == 'POST' and response.ok:
            # Capture the cleanup data before navigation discards the response body.
            data = response.json()
            token = data.get('access_token')
            if isinstance(token, str) and token:
                signed_in = (response.request.headers['apikey'], token)

    page.on('response', track_session)
    try:
        page.goto(ORIGIN + '/intent?signin=1', wait_until='domcontentloaded')
        if page.url != ORIGIN + '/intent?signin=1':
            raise ValueError('Unexpected sign-in URL')
        page.get_by_label('Email', exact=True).fill(email)
        page.get_by_label('Password', exact=True).fill(password)
        stage = 'sign in and verify Enhanced entitlement'
        with page.expect_response(lambda response: (
            response.url == ORIGIN + '/api/billing/status'
            and 'authorization' in response.request.headers
        )) as billing:
            page.locator('form').get_by_role('button', name='Sign in', exact=True).click()
        data = billing.value.json()
        if not (billing.value.ok and data.get('authenticated') is True
                and data.get('tier') == 'enhanced' and data.get('workbench') == 'full'):
            raise ValueError('Unexpected billing status')
        print('PASS password sign-in and Enhanced workbench entitlement')
        stage = 'verify session persistence and Virtual Lab access'
        with page.expect_response(lambda response: response.url == ORIGIN + '/api/virtual-lab') as access:
            page.goto(ORIGIN + '/virtual-lab/demo', wait_until='domcontentloaded')
        if not (access.value.ok and access.value.json().get('authorized') is True):
            raise ValueError('Unexpected Virtual Lab entitlement')
        navigation = page.get_by_role('navigation', name='VirtualLab scientific workspaces', exact=True)
        navigation.get_by_role('button', name='File analysis', exact=True).click()
        page.get_by_label('Select numeric dataset').set_input_files(dict(
            name='gic-smoke.csv', mimeType='text/csv', buffer=b'channel,value\nfixture,2\nfixture,4'
        ))
        stats = page.locator('dl[aria-label="Series statistics"]')
        expect(stats).to_be_visible()
        expect(stats.locator('dd')).to_have_text(['2', '2', '4', '3', '1'])
        print('PASS persisted session, Virtual Lab access and browser-local import')
        stage = 'sign out and verify guest access'
        page.goto(ORIGIN + '/intent', wait_until='domcontentloaded')
        with page.expect_response(lambda response: response.url == LOGOUT and response.request.method == 'POST') as logout:
            page.get_by_role('button', name='Sign out', exact=True).first.click()
        if not logout.value.ok:
            raise ValueError('Logout request failed')
        signed_out = True
        page.goto(ORIGIN + '/intent', wait_until='domcontentloaded')
        # The guest welcome message only renders when a hosted model is online.
        # Check the signed-out controls and storage without reading the session.
        expect(page.get_by_role('button', name='Log in / Sign up', exact=True)).to_be_visible()
        expect(page.get_by_role('button', name='Sign out', exact=True)).to_have_count(0)
        if not page.evaluate("() => !Object.keys(localStorage).includes('gic-loosemouth-session')"):
            raise ValueError('Session still present after logout')
        print('PASS sign-out and guest session after reload')
    except Exception:
        # Browser errors can contain page text, request details or input values.
        raise RuntimeError(f'Authenticated smoke check failed during {stage}.') from None
    finally:
        if signed_in is not None and not signed_out:
            try:
                public_key, token = signed_in
                response = page.request.post(LOGOUT + '?scope=local', headers={
                    'apikey': public_key,
                    'Authorization': 'Bearer ' + token,
                }, max_redirects=0, max_retries=0, timeout=5000)
                if not response.ok:
                    raise ValueError('Cleanup logout failed')
                print('Test-account session revoked after the failed check.')
            except Exception:
                print('Test-account session revocation could not be confirmed.', file=sys.stderr)


def main():
    email = os.environ.get('GIC_TEST_EMAIL')
    password = os.environ.get('GIC_TEST_PASSWORD')
    if not email or not password:
        print('Blocked. Configure GIC_TEST_EMAIL and GIC_TEST_PASSWORD.', file=sys.stderr)
        return 1
    try:
        with sync_playwright() as playwright:
            with playwright.chromium.launch() as browser:
                context = browser.new_context(service_workers='block', viewport=dict(width=1440, height=900))
                context.route('**/*', lambda route: route.continue_() if permits(route.request) else route.abort())
                check(context.new_page(), email, password)
    except RuntimeError as error:
        print(error, file=sys.stderr)
        return 1
    except Exception:
        print('Authenticated smoke runner failed to start or close.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
