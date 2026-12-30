"""Verify project canonicals and sitemap entries against a running build."""
import argparse
from html.parser import HTMLParser
from urllib.request import urlopen
from xml.etree import ElementTree

SITE = 'https://www.globalintentcompany.space'
PROJECTS = (
    ('/research/physio-model', '/research/physiological-model'),
    ('/software/resumebuilder', '/software/resume-builder'),
    ('/virtual-lab/virtual-lab', '/virtual-lab/core'),
    ('/systems/kernos', '/systems/kernos'),
)


class Canonicals(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        properties = dict(attrs)
        if tag == 'link' and properties.get('rel') == 'canonical':
            self.urls.append(properties.get('href'))


def read(origin, path):
    url = origin + path
    with urlopen(url, timeout=25) as response:
        if response.status != 200 or response.url != url:
            raise SystemExit(f'{path} returned {response.status} at {response.url}')
        return response.read().decode('utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--origin', default='http://127.0.0.1:3971')
    origin = parser.parse_args().origin.rstrip('/')
    sitemap = ElementTree.fromstring(read(origin, '/sitemap.xml'))
    listed = [node.text for node in sitemap.findall('.//{*}loc')]
    for alias, canonical in PROJECTS:
        if listed.count(SITE + canonical) != 1:
            raise SystemExit(f'Expected one sitemap entry for {canonical}')
        if alias != canonical and SITE + alias in listed:
            raise SystemExit(f'Legacy alias {alias} appears in the sitemap')
        for path in dict.fromkeys((alias, canonical)):
            links = Canonicals()
            links.feed(read(origin, path))
            if links.urls != [SITE + canonical]:
                raise SystemExit(f'{path} expected canonical {canonical}, got {links.urls!r}')
    print('Passed canonical tags, sitemap entries, and direct access across four dossier families')
