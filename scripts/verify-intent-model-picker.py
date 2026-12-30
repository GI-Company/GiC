"""Run python scripts/verify-intent-model-picker.py against Next on port 3971."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check_picker(browser):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    page = context.new_page()
    page.goto(ORIGIN + '/intent')
    draft = page.get_by_placeholder('Message LooseMouth…')
    draft.fill('Unsent draft')
    picker = page.get_by_role('combobox', name='LooseMouth models')
    open_model = page.get_by_role('button', name='Open model', exact=True)

    picker.press('ArrowDown')
    expect(picker).to_have_value('mini')
    expect(page).to_have_url(ORIGIN + '/intent', timeout=2000)
    expect(draft).to_have_value('Unsent draft')
    picker.press('ArrowDown')
    expect(picker).to_have_value('sft1000')
    expect(page).to_have_url(ORIGIN + '/intent')
    expect(draft).to_have_value('Unsent draft')
    page.set_viewport_size({'width': 1440, 'height': 900})
    expect(picker).to_have_value('sft1000')
    expect(open_model).to_be_enabled()
    page.set_viewport_size({'width': 390, 'height': 844})
    expect(picker).to_have_value('sft1000')
    picker.focus()
    page.keyboard.press('Tab')
    expect(open_model).to_be_focused()
    page.keyboard.press('Enter')
    expect(page).to_have_url(ORIGIN + '/intent?mini=1&checkpoint=sft1000')
    expect(picker).to_have_value('sft1000')
    expect(open_model).to_be_disabled()

    picker.press('ArrowUp')
    expect(picker).to_have_value('mini')
    expect(page).to_have_url(ORIGIN + '/intent?mini=1&checkpoint=sft1000')
    open_model.press('Space')
    expect(page).to_have_url(ORIGIN + '/intent?mini=1&checkpoint=facts500')
    expect(picker).to_have_value('mini')
    expect(open_model).to_be_disabled()
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_picker(browser)
        finally:
            browser.close()
    print('Passed keyboard model selection, draft preservation, and explicit model navigation')
