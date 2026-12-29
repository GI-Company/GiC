"""Run with Python Playwright against a local production build on port 3971."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def composer(page):
    return page.get_by_placeholder('Message LooseMouth…')


def update_button(page):
    return page.get_by_role('button', name='Update now', exact=True)


def check_install_prompt(browser):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    page_errors = []
    page.on('pageerror', lambda error: page_errors.append(str(error)))
    context.route(ORIGIN + '/api/intent', lambda route: route.fulfill(json={'models': ['fast']})
                  if route.request.method == 'GET' else route.abort())
    page.goto(ORIGIN + '/intent', wait_until='domcontentloaded')
    page.get_by_role('button', name='Open sessions and settings').click()
    menu = page.get_by_role('dialog', name='Sessions and settings')
    install = menu.get_by_role('button', name='Install chat app')
    for outcome in ('dismissed', 'unavailable'):
        page.evaluate("""outcome => {
            window.installPromptCalls = 0;
            const offer = new Event('beforeinstallprompt', {cancelable: true});
            offer.prompt = async () => {
                window.installPromptCalls++;
                if (outcome === 'unavailable') throw new Error('Install prompt unavailable');
            };
            offer.userChoice = Promise.resolve({outcome: 'dismissed'});
            window.dispatchEvent(offer);
        }""", outcome)
        expect(install).to_be_visible()
        install.click()
        assert page.evaluate('window.installPromptCalls') == 1
        expect(install).to_be_hidden()
        expect(menu.get_by_text('Install becomes available', exact=False)).to_be_visible()
    assert not page_errors, page_errors
    context.close()
    print('Dismissed and unavailable install prompts are retired without an unhandled error')


def check(browser, older_page=False):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
    context.set_default_timeout(10000)
    context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(ORIGIN + '/') else route.abort())
    first = context.new_page()
    # Simulate slow installation without replacing the browser's worker lifecycle.
    first.add_init_script("""if (!sessionStorage.getItem('released')) {
      const sw = navigator.serviceWorker;
      const register = sw.register.bind(sw);
      const gate = new Promise(resolve => window.releaseWorker = resolve);
      sw.register = async (...args) => { await gate; return register(...args); };
    }""")
    if older_page:
        # Simulate HTML loaded just before a deployment. The worker and
        # controllerchange events still come from the real local server.
        def older_html(route):
            response = route.fetch()
            html = response.text()
            if 'local-development' not in html:
                raise RuntimeError('Run the local build without Vercel version overrides')
            route.fulfill(response=response, body=html.replace('local-development', 'older-build'))
        first.route(ORIGIN + '/intent', older_html)
    first.goto(ORIGIN + '/intent')
    composer(first).fill('first draft')
    first.evaluate("sessionStorage.setItem('released', 'yes'); window.releaseWorker()")
    first.wait_for_function('!!navigator.serviceWorker.controller')
    first.wait_for_timeout(600)
    expect(composer(first)).to_have_value('first draft')
    if older_page:
        expect(update_button(first)).to_be_visible()
        expect(composer(first)).to_have_value('first draft')
        print('Newer worker prompted an uncontrolled page without reloading it')
        context.close()
        return
    expect(update_button(first)).to_be_hidden()
    print('First activation preserved draft')

    second = context.new_page()
    second.goto(ORIGIN + '/intent')
    composer(second).fill('second draft')
    # Changing the script URL starts a real update for the same registration.
    first.evaluate("""async () => {
      await navigator.serviceWorker.register('/chat-sw.js?revision=2', {scope:'/intent'});
    }""")
    update_button(second).wait_for()
    expect(second.get_by_text("Updating reloads this tab and clears unsent text.")).to_be_visible()
    if second.evaluate("document.documentElement.scrollWidth > window.innerWidth"):
        raise AssertionError("Update banner overflows the mobile viewport")
    with first.expect_navigation():
        update_button(first).click()
    second.wait_for_function("navigator.serviceWorker.controller.scriptURL.includes('revision=2')")
    expect(composer(second)).to_have_value('second draft')
    with second.expect_navigation():
        update_button(second).click()
    print('Each tab reloaded only after local approval')
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_install_prompt(browser)
            check(browser)
            check(browser, older_page=True)
        finally:
            browser.close()
