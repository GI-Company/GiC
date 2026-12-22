"""Run with Python Playwright and installed site dependencies. No hosted services."""
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def check(page, path):
    panel = page.locator("section")
    with page.expect_download() as download:
        panel.get_by_role("button", name="Export session").click()
    download.value.save_as(path)
    field = panel.get_by_label("Verify a saved ledger")
    status = panel.get_by_role("status")
    panel.get_by_text("Alter artifact bytes").click()
    expect(status).to_contain_text("HASH_MISMATCH")

    # Use a real path. In-memory file payloads don't reproduce native reselection.
    original = path.read_bytes()
    field.set_input_files(path)
    expect(status).to_contain_text("CHECKSUMS_MATCH")
    expect(status).to_contain_text(path.name)
    expect(field).to_have_value("")
    data = json.loads(original)
    data["artifacts"][0]["content"] += " "
    path.write_text(json.dumps(data))
    field.set_input_files(path)
    expect(status).to_contain_text("HASH_MISMATCH")
    expect(panel.locator("details")).to_have_count(0)

    path.write_text("{")
    field.set_input_files(path)
    expect(panel.get_by_role("alert")).to_be_visible()
    expect(status).to_have_count(0)
    path.write_bytes(original)
    field.set_input_files(path)
    expect(status).to_contain_text("CHECKSUMS_MATCH")
    expect(panel.get_by_role("alert")).to_have_count(0)


def run(folder):
    # Mount only the real client component in a disposable local Next app.
    (folder / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
    (folder / "pages").mkdir()
    (folder / "lib").mkdir()
    for name in ("virtual-lab-demo.ts", "virtual-lab-ledger.ts"):
        shutil.copy(ROOT / "lib" / name, folder / "lib")
    shutil.copy(ROOT / "components/virtual-lab/EvidenceLedgerPanel.tsx", folder)
    (folder / "tsconfig.json").write_text('{"compilerOptions":{"paths":{"@/*":["./*"]}}}')
    (folder / "pages/index.tsx").write_text(
        'import Panel from "../EvidenceLedgerPanel";'
        'export default function Test(){return <Panel entries={[{kind:"note"}]}/>}'
    )
    # Bind atomically and publish the assigned port only after Next is ready.
    (folder / "server.cjs").write_text("""
const app = require('next')({dev: true, hostname: '127.0.0.1'});
app.prepare().then(() => {
  const server = require('node:http').createServer(app.getRequestHandler());
  server.listen(0, '127.0.0.1', () => {
    require('node:fs').writeFileSync('port', String(server.address().port));
  });
});
""")
    with subprocess.Popen(
        ["node", "server.cjs"],
        cwd=folder, env={**os.environ, "NEXT_TELEMETRY_DISABLED": "1"},
    ) as server:
        try:
            port_file = folder / "port"
            for _ in range(120):
                if server.poll() is not None:
                    raise RuntimeError("Local test server exited")
                if port_file.exists() and port_file.stat().st_size:
                    break
                time.sleep(0.5)
            else:
                raise TimeoutError("Local test server did not start")
            port = int(port_file.read_text())
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
                page = browser.new_page(viewport={"width": 375, "height": 760})
                page.goto(f"http://127.0.0.1:{port}/")
                check(page, folder / "record.json")
                browser.close()
        finally:
            server.terminate()


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        run(Path(directory))
