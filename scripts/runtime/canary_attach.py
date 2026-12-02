"""One bounded V8 attachment to a fingerprinted desktop, without replacing its helper."""
import sys as _bridge_sys
from pathlib import Path as _BridgePath
_bridge_sys.path.insert(0, str(_BridgePath(__file__).resolve().parents[1] / 'lib'))
from bridge_paths import ROOT
import hashlib
import json
from pathlib import Path
import sys
from attachment_runtime import evaluate_v8_payload, wrap_canary_iife
from desktop_inventory import attach_pid, desktop_rows, process_rows


def attach(data):
    build = data['build']
    app = build['app']
    exe = Path(build['executable'])
    files = {'executableSha256': exe, 'asarSha256': exe.parent / 'resources/app.asar'}
    if app == 'codex':
        files['chromeSha256'] = exe.parent / 'chrome.dll'
    for key, file in files.items():
        with file.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != build['hashes'][key]:
                raise ValueError('Desktop fingerprint changed')
    rows = [row for row in desktop_rows(process_rows()) if row['app'] == app]
    if len(rows) != 1 or rows[0].get('accessDenied') or any(rows[0][k] != build[k] for k in ('pid', 'createdAt', 'executable')):
        raise ValueError('Desktop process generation changed')

    target_pid = attach_pid(build['pid'], data.get('host'))
    timeout_ms = max(15000, min(int(data.get('callbackWaitMs', 45000)), 60000))
    script = wrap_canary_iife(data['code'])
    evaluate_v8_payload(target_pid, script, app, timeout_ms=timeout_ms, root=ROOT)


if __name__ == '__main__':
    attach(json.load(sys.stdin))
