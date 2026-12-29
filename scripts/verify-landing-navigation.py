"""Check disclosure keyboard behavior against a local Next.js server."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3976'


def check_mobile_navigation(browser):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    page.goto(ORIGIN + '/')
    toggle = page.locator('button[aria-controls="gic-mobile-nav"]')
    navigation = page.get_by_role('navigation', name='Mobile navigation')
    first_link = navigation.get_by_role('link', name='INTENT / LooseMouth', exact=True)

    toggle.press('Enter')
    page.keyboard.press('Tab')
    expect(first_link).to_be_focused()
    page.keyboard.press('Escape')
    expect(toggle).to_have_attribute('aria-expanded', 'false', timeout=1500)
    expect(toggle).to_be_focused()
    expect(navigation).to_be_hidden()

    toggle.press('Space')
    expect(toggle).to_have_attribute('aria-expanded', 'true')
    navigation.get_by_role('link', name='Contact', exact=True).focus()
    page.keyboard.press('Tab')
    expect(page.get_by_role('main').get_by_role('link', name='Create free account').first).to_be_focused()
    expect(toggle).to_have_attribute('aria-expanded', 'false')
    expect(navigation).to_be_hidden()

    toggle.press('Enter')
    page.keyboard.press('Tab')
    expect(first_link).to_be_focused()
    page.set_viewport_size({'width': 1440, 'height': 900})
    expect(page.get_by_role('button', name='Products', exact=True)).to_be_focused()
    expect(toggle).to_have_attribute('aria-expanded', 'false')
    context.close()


def check_products_disclosure(browser):
    context = browser.new_context(viewport={'width': 1440, 'height': 900}, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    page.goto(ORIGIN + '/')
    navigation = page.get_by_role('navigation', name='Main navigation')
    products = navigation.get_by_role('button', name='Products', exact=True)
    links = page.locator('#gic-product-nav').get_by_role('link')
    developers = navigation.get_by_role('link', name='Developers', exact=True)

    products.press('Enter')
    expect(products).to_have_attribute('aria-expanded', 'true')
    expect(links.first).to_be_visible()
    for index in range(5):
        page.keyboard.press('Tab')
        expect(links.nth(index)).to_be_focused()
    page.keyboard.press('Escape')
    expect(products).to_have_attribute('aria-expanded', 'false')
    expect(products).to_be_focused()
    page.keyboard.press('Tab')
    expect(developers).to_be_focused()

    products.press('Space')
    expect(products).to_have_attribute('aria-expanded', 'true')
    page.keyboard.press('Escape')
    expect(products).to_have_attribute('aria-expanded', 'false')
    expect(products).to_be_focused()

    products.press('Enter')
    expect(products).to_have_attribute('aria-expanded', 'true')
    for _ in range(6):
        page.keyboard.press('Tab')
    expect(developers).to_be_focused()
    expect(products).to_have_attribute('aria-expanded', 'false')

    products.hover()
    products.press('Enter')
    expect(links.first).to_be_visible()
    page.keyboard.press('Tab')
    expect(links.first).to_be_focused()
    page.mouse.move(2, 110)
    expect(products).to_have_attribute('aria-expanded', 'false')
    expect(products).to_be_focused()
    page.keyboard.press('Tab')
    expect(developers).to_be_focused()
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_products_disclosure(browser)
            check_mobile_navigation(browser)
        finally:
            browser.close()
    print('Passed desktop and mobile navigation keyboard checks')
