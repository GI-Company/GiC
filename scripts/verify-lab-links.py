"""Playwright against local standalone port 3971, with isolated entitlement fixtures."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'
LAB = ORIGIN + '/virtual-lab/demo'
LINK = '#lab=v1&tool=optics&exposure=25&laser=65&gain='


def check(browser):
    page = browser.new_page(viewport={'width': 1280, 'height': 860}, service_workers='block')
    unexpected = []
    structure_requests = []

    def handle(route):
        request = route.request
        if request.method != 'GET':
            unexpected.append(request.method)
            route.abort()
        elif request.url == ORIGIN + '/api/virtual-lab':
            route.fulfill(json={'authorized': True, 'tier': 'researcher', 'accountId': 'fixture'})
        elif request.url == ORIGIN + '/auth/v1/user':
            route.fulfill(json={'id': 'fixture'})
        elif request.url.startswith(ORIGIN + '/api/virtual-lab/structure?'):
            structure_requests.append(request.url)
            route.fulfill(status=503, json={})
        elif request.url.startswith(ORIGIN + '/rest/v1/loosemouth_user_preferences?'):
            route.fulfill(json=[{'data_collection_enabled': False}])
        elif request.url.startswith(ORIGIN + '/'):
            route.continue_()
        else:
            route.abort()

    page.route('**/*', handle)
    # Count writes across the checking-to-guest transition without changing time.
    page.add_init_script("""
        window.linkWrites = 0;
        window.structureFetchSelection = [];
        const fetch = window.fetch.bind(window);
        window.fetch = (...args) => {
            const url = typeof args[0] === 'string' ? args[0] : args[0].url;
            if (url?.startsWith('/api/virtual-lab/structure?')) {
                const selected = document.querySelector(
                    'nav[aria-label="VirtualLab scientific workspaces"] button[aria-current="page"]'
                );
                window.structureFetchSelection.push(
                    Boolean(selected?.textContent.includes('Multi-scale biology'))
                );
            }
            return fetch(...args);
        };
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
            if (key === 'gic-lab-share-v1') window.linkWrites++;
            return save.call(this, key, value);
        };
    """)
    page.goto(LAB + LINK + '2')
    expect(page.get_by_role('button', name='Start free experiment')).to_be_visible()
    heading = page.get_by_role('heading', name='Optical acquisition sandbox')
    expect(page.get_by_text('Optical acquisition sandbox', exact=True)).to_have_count(0)
    if page.evaluate('window.linkWrites') != 1:
        raise AssertionError('Access resolution reset the link expiry')
    page.goto(LAB + LINK + '3')
    page.wait_for_function("""() => JSON.parse(sessionStorage.getItem('gic-lab-share-v1'))?.hash.endsWith('gain=3')""")
    page.evaluate("""() => new Promise(resolve => {
        window.addEventListener('hashchange', () => resolve(true), {once: true});
        window.location.hash = '';
    })""")
    # Model the round trip as a full navigation with no fragment on return.
    page.goto(ORIGIN + '/virtual-lab')
    page.evaluate("""() => localStorage.setItem('gic-loosemouth-session',
        JSON.stringify({access_token: 'local-fixture', expires_at: Date.now()/1000+3600}))""")
    page.goto(LAB)
    expect(heading).to_be_visible()
    gain = page.get_by_role('slider', name='Gain', exact=True)
    expect(gain).to_have_value('3')
    page.get_by_role('button', name='Back to overview').click()
    expect(heading).to_be_hidden()
    page.goto(LAB + LINK + '4')
    expect(heading).to_be_visible()
    expect(gain).to_have_value('4')
    page.get_by_role('navigation', name='VirtualLab scientific workspaces').get_by_role(
        'button', name='File analysis'
    ).press('Enter')
    expect(page.get_by_role('heading', name='Local instrument data analysis')).to_be_focused()
    expect(heading).to_be_hidden()
    page.reload()
    expect(heading).to_be_visible()
    expect(gain).to_have_value('4')
    page.goto(LAB + LINK + '999')
    expect(page.get_by_text('This settings link is invalid', exact=False)).to_be_visible()
    expect(gain).to_have_value('4')
    expect(page.get_by_text('Session frames', exact=False)).to_have_count(0)

    page.evaluate("""() => {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {writeText: async () => { throw new Error('Clipboard denied'); }}
        });
    }""")
    copy = page.get_by_role('button', name='Copy settings link', exact=True)
    copy.click()
    manual = page.get_by_role('textbox', name='Copy settings link manually')
    expect(manual).to_have_value(LAB + LINK + '4')
    expect(manual).to_have_attribute('readonly', '')
    gain.press('ArrowRight')
    edited = gain.input_value()
    assert edited != '4'
    expect(manual).to_have_count(0)

    page.evaluate("""() => {
        navigator.clipboard.writeText = () => new Promise((_, reject) => {
            window.rejectOldClipboardWrite = reject;
        });
    }""")
    copy.click()
    page.wait_for_function('typeof window.rejectOldClipboardWrite === "function"')
    gain.press('ArrowRight')
    newest = gain.input_value()
    assert newest != edited
    page.evaluate("""() => {
        navigator.clipboard.writeText = async text => { window.copiedSettings = text; };
    }""")
    copy.click()
    expect(page.get_by_text('Settings link copied.', exact=False)).to_be_visible()
    page.evaluate("async () => { window.rejectOldClipboardWrite(new Error('Clipboard denied')); await Promise.resolve(); }")
    expect(page.get_by_text('Settings link copied.', exact=False)).to_be_visible()
    expect(manual).to_have_count(0)
    assert page.evaluate('window.copiedSettings') == LAB + LINK + newest
    assert not structure_requests, 'Opening an optical settings link fetched coordinates in a hidden panel'
    navigation = page.get_by_role('navigation', name='VirtualLab scientific workspaces')
    structure = navigation.get_by_role('button', name='Multi-scale biology')
    with page.expect_request(lambda request: request.url.startswith(ORIGIN + '/api/virtual-lab/structure?')):
        structure.click()
    expect(page.get_by_role('heading', name='PDB reference structure viewer')).to_be_visible()
    selected_at_fetch = page.evaluate('window.structureFetchSelection')
    assert selected_at_fetch and all(selected_at_fetch), selected_at_fetch
    page.get_by_role('navigation', name='World scale').get_by_role('button', name='Tissue').click()
    navigation.get_by_role('button', name='File analysis').click()
    structure.click()
    expect(page.get_by_role('heading', name='Retinal tissue concept map')).to_be_visible()
    if unexpected:
        raise AssertionError('Unexpected non-GET request')
    page.close()
    print('Guest gate, authorized deep link, clipboard fallback and retry, invalid input and no automatic runs passed')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
