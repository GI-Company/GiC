"""Run with Python Playwright against a local production build on port 3971."""
import os

from playwright.sync_api import sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def composer(page):
    return page.get_by_placeholder('Message LooseMouth…')


def update_button(page):
    return page.get_by_role('button', name='Update now', exact=True)


def check(browser):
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
    first.goto(ORIGIN + '/intent')
    composer(first).fill('first draft')
    first.evaluate("sessionStorage.setItem('released', 'yes'); window.releaseWorker()")
    first.wait_for_function('!!navigator.serviceWorker.controller')
    first.wait_for_timeout(600)
    assert composer(first).input_value() == 'first draft', 'first activation discarded the draft'
    assert not update_button(first).is_visible()
    print('First activation preserved draft')

    second = context.new_page()
    second.goto(ORIGIN + '/intent')
    composer(second).fill('second draft')
    # Changing the script URL starts a real update for the same registration.
    first.evaluate("""async () => {
      await navigator.serviceWorker.register('/chat-sw.js?revision=2', {scope:'/intent'});
    }""")
    update_button(second).wait_for()
    assert second.get_by_text("Updating reloads this tab and clears unsent text.").is_visible()
    assert second.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    with first.expect_navigation():
        update_button(first).click()
    second.wait_for_function("navigator.serviceWorker.controller.scriptURL.includes('revision=2')")
    assert composer(second).input_value() == 'second draft', 'another tab discarded the draft'
    with second.expect_navigation():
        update_button(second).click()
    print('Each tab reloaded only after local approval')
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check(browser)
        finally:
            browser.close()
