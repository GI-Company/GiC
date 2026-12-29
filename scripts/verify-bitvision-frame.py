"""Check the real embedded layout against a local Next dev server on port 3972."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3972'


def check(browser):
    page = browser.new_page(viewport={'width': 390, 'height': 844}, service_workers='block', reduced_motion='reduce')
    # Keep this a layout test. No checkpoint or browser runtime download.
    page.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page.goto(ORIGIN + '/virtual-lab/bitvision-cell', wait_until='domcontentloaded')
    frame = page.locator('iframe[title^="BitVision-Cell"]')
    expect(page.frame_locator('iframe').locator('footer')).to_be_attached()
    fits = """() => {
        const frame = document.querySelector('iframe');
        const height = frame.contentDocument.body.offsetHeight;
        return Math.abs(frame.clientHeight - height) <= 8 && height > 720;
    }"""
    page.wait_for_function(fits)
    mobile = frame.evaluate('(frame) => frame.clientHeight')
    page.set_viewport_size({'width': 1440, 'height': 900})
    page.wait_for_function(fits, timeout=7000)
    desktop = frame.evaluate('(frame) => frame.clientHeight')
    assert desktop < mobile, (mobile, desktop)
    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_function(fits)
    assert frame.evaluate('(frame) => frame.clientHeight') > desktop
    print('PASS BitVision frame follows content at mobile, desktop and mobile widths')

    jump = page.get_by_role('button', name='Jump to dashboard')
    dashboard = page.frame_locator('iframe').locator('.layout > aside')
    jump.press('Enter')
    expect(dashboard).to_be_focused()
    page.keyboard.press('Tab')
    expect(dashboard.get_by_role('link', name='Training source')).to_be_focused()
    print('PASS dashboard jump moves keyboard focus to the measurements and source links')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        with playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH')) as browser:
            check(browser)
