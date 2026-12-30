"""Check the public research explorer citation using local clipboard fixtures."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check_citation(browser):
    context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
    context.route('**/*', lambda route: route.continue_() if (
        route.request.method == 'GET' and route.request.url.startswith(ORIGIN + '/')
    ) else route.abort())
    context.add_init_script("""
        Object.defineProperty(navigator, 'clipboard', { value: {
            writeText: async text => {
                if (!window.allowCopy) throw new Error('Clipboard denied');
                await new Promise(resolve => { window.finishCopy = resolve; });
                window.copiedCitation = text;
            }
        }});
    """)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(ORIGIN + '/explorer?node=cortex')
    dossier = page.locator('#research-dossier')
    button = dossier.get_by_role('button', name='Copy Record Citation')
    button.click()
    expect(dossier.get_by_role('status').filter(has_text='Clipboard unavailable')).to_be_visible(timeout=2000)
    citation = dossier.get_by_role('textbox', name='Record citation')
    expect(citation).to_be_visible()
    text = citation.input_value()
    assert 'Cortex (CORTEX-ARCH)' in text and 'Global Intent Company Technical Record.' in text
    citation.focus()
    assert citation.evaluate('(el) => el.selectionEnd - el.selectionStart') == len(text)
    assert not errors, errors

    page.evaluate('window.allowCopy = true')
    button.press('Enter')
    expect(button).to_be_disabled()
    expect(dossier.get_by_role('status').filter(has_text='Waiting for clipboard access')).to_be_visible()
    expect(citation).to_have_value(text)
    page.evaluate('window.finishCopy()')
    expect(dossier.get_by_role('status').filter(has_text='Citation copied.')).to_be_visible()
    expect(citation).to_have_count(0)
    assert page.evaluate('window.copiedCitation') == text
    expect(button).to_be_enabled()
    expect(dossier.get_by_role('status')).to_have_text('')
    assert not errors, errors
    context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
        try:
            check_citation(browser)
        finally:
            browser.close()
    print('Passed narrow-screen research citation success and denied clipboard fallback')
