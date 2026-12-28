"""Local Next on port 3971. No prompts or files leave the browser."""
import os

from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:3971'


def check(browser):
    page = browser.new_page(viewport=dict(width=390, height=844), service_workers='block')

    def intercept(route):
        if route.request.method != 'GET' or not route.request.url.startswith(ORIGIN + '/'):
            return route.abort()
        if route.request.url == ORIGIN + '/api/intent':
            return route.fulfill(json={'models': ['fast'], 'multimodal': True})
        if route.request.url == ORIGIN + '/api/billing/status':
            return route.fulfill(json={'authenticated': True, 'tier': 'paid', 'limit': 100, 'workbench': 'paid'})
        route.continue_()

    page.route('**/*', intercept)
    page.goto(ORIGIN + '/intent', wait_until='networkidle', timeout=90000)
    expect(page.get_by_role('button', name='Attach image')).to_be_enabled()
    page.evaluate("""() => {
        const abort = FileReader.prototype.abort;
        window.aborts = 0;
        FileReader.prototype.abort = function() {
            window.aborts++;
            return abort.call(this);
        };
        const read = FileReader.prototype.readAsDataURL;
        FileReader.prototype.readAsDataURL = function(file) {
            if (file.name === 'slow.png') window.finishRead = () => read.call(this, file);
            else read.call(this, file);
        };
        const encode = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = function(...args) {
            if (args[0] === 'image/webp') window.encodes++;
            return encode.apply(this, args);
        };
        window.encodes = 0;
    }""")
    image = page.locator('input[type=file][accept*="image/png"]')
    png = page.screenshot(clip=dict(x=0, y=0, width=3, height=3))

    def choose(name):
        image.set_input_files(dict(name=name, mimeType='image/png', buffer=png))

    def finish(count):
        page.evaluate('window.finishRead()')
        assert page.evaluate('window.aborts') == count
        page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')

    choose('slow.png')
    page.get_by_role('button', name='New session', exact=True).click()
    finish(1)
    expect(page.get_by_text('slow.png', exact=True)).to_have_count(0)
    page.get_by_placeholder('Message LooseMouth…').fill('Local draft')
    send = page.get_by_role('button', name='Send message')
    choose('slow.png')
    expect(send).to_be_disabled()
    choose('latest.png')
    expect(page.get_by_text('latest.png', exact=True)).to_be_visible()
    finish(2)
    expect(page.get_by_text('latest.png', exact=True)).to_be_visible()
    expect(send).to_be_enabled()
    assert page.evaluate('window.encodes') == 1
    expect(page.get_by_role('checkbox', name='Web', exact=True)).to_be_disabled()
    page.get_by_role('button', name='Open sessions and settings').click()
    expect(page.get_by_role('checkbox', name='Web research')).to_be_disabled()
    page.get_by_role('button', name='Close menu', exact=True).click()
    choose('slow.png')
    expect(send).to_be_disabled()
    page.get_by_role('button', name='Remove attached image').click()
    finish(3)
    assert page.evaluate('window.encodes') == 1
    expect(page.get_by_role('button', name='Remove attached image')).to_have_count(0)
    expect(send).to_be_enabled()

    page.add_init_script('''localStorage.setItem('gic-loosemouth-session', JSON.stringify({
        access_token:'fixture', refresh_token:'fixture', expires_at:Date.now()/1000+3600,
        user:{id:'local-user'}
    }))''')
    page.reload(wait_until='networkidle')
    agent = page.get_by_role('checkbox', name='Workspace agent')
    agent.check(timeout=10000)
    expect(page.get_by_role('button', name='Attach image')).to_be_disabled()
    expect(page.get_by_role('checkbox', name='Web', exact=True)).to_be_disabled()
    agent.uncheck()
    expect(page.get_by_role('button', name='Attach image')).to_be_enabled()


if __name__ == '__main__':
    with sync_playwright() as pw:
        with pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH')) as browser:
            check(browser)
