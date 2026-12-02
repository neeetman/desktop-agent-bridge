"""Shared coordinator client and native V8 payload runner. No token is returned."""
import sys as _bridge_sys
from pathlib import Path as _BridgePath
_bridge_sys.path.insert(0, str(_BridgePath(__file__).resolve().parents[1] / 'lib'))
from bridge_paths import ROOT, source_file
import ctypes
from ctypes import wintypes as _w
import json
import os
from pathlib import Path
import subprocess


class AttachmentError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def request(action, data):
    result = subprocess.run(['node', str(source_file(ROOT, 'compat-service.mjs')), action],
                            input=json.dumps(data), capture_output=True, text=True,
                            timeout=30, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    value = json.loads(result.stdout)
    if value.get('error'):
        raise AttachmentError(value['code'], value['error'])
    return value


def selection(app, capability, pid=None):
    return request('resolve', {'app': app, 'capability': capability, 'pid': pid})


def compile_payload(selected, kind):
    """Build the self-contained application bootstrap IIFE returning a JSON string."""
    adapter = Path(selected['adapterRoot'])
    app = selected['app']
    manifest = selected['profile']['manifests'][kind]
    config = {'binding': selected['binding'], 'manifest': manifest, 'adapterRoot': str(adapter)}
    file = adapter / {'execution': 'codex-main-execution.cjs', 'mcp': 'codex-main-mcp.cjs',
                       'claude': 'claude-main-attach.cjs'}[kind]
    if app == 'claude':
        config.update({'connectionFile': str(ROOT / 'runtime/claude-relay/connection.json'),
                       'bootstrapFile': str(ROOT / 'runtime/claude-relay/bootstrap-files.js'),
                       'pipe': r'\\.\pipe\claude-gui-bridge-control',
                       'transport': manifest['transport'], 'revision': selected['profile']['adapterDigest']})
        arguments = json.dumps(config)
    else:
        arguments = json.dumps(str(ROOT)) + ',' + json.dumps(config)
    built = subprocess.run(
        ['node', '-e',
         'const f=require(process.argv[1]);process.stdout.write("(()=>{try{return ("+f.toString()+")("+process.argv[2]+");}catch(e){return JSON.stringify({installed:false,code:e.code,reason:e.message});}})()");',
         str(file), arguments],
        capture_output=True, text=True, check=True,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    return built.stdout


def wrap_canary_iife(expression):
    """Wrap a canary JS expression so uncaught exceptions serialize into JSON."""
    return (
        '(()=>{try{const __r=(' + expression + ');'
        'return typeof __r==="string"?__r:JSON.stringify(__r??{installed:false});}'
        'catch(e){return JSON.stringify({installed:false,'
        'code:(e&&e.code)||"EVALUATION_FAILED",'
        'reason:String((e&&e.message)||e)});}})()'
    )


def v8host_binaries(root=ROOT):
    root = Path(root)
    candidates = []
    override = os.environ.get('DESKTOP_BRIDGE_V8HOST_BIN_DIR')
    if override:
        candidates.append(Path(override))
    candidates.extend([
        root / 'native/v8host/bin',
        root / 'native/v8host/build/release/bin',
        root / 'native/v8host/build/release/Release',
    ])
    for folder in candidates:
        exe = folder / 'v8inject.exe'
        dll = folder / 'v8host.dll'
        if exe.is_file() and dll.is_file():
            return exe, dll
    raise AttachmentError(
        'V8HOST_BINARY_MISSING',
        'Native V8 host binaries (v8inject.exe / v8host.dll) are not built under native/v8host',
    )


def evaluate_v8_payload(pid, script_utf8, app, timeout_ms=45000, resume=False, root=ROOT):
    injector_exe, payload_dll = v8host_binaries(root)
    work_dir = Path(root) / 'runtime' / 'v8host-jobs'
    work_dir.mkdir(parents=True, exist_ok=True)
    stdin_payload = {
        'pid': int(pid),
        'dllPath': str(payload_dll),
        'script': script_utf8,
        'module': 'claude.exe' if app == 'claude' else 'chrome.dll',
        'workDir': str(work_dir),
        'timeoutMs': int(timeout_ms),
        'resume': bool(resume),
        'unload': True,
    }
    proc_timeout = max(20, int(timeout_ms / 1000) + 20)
    completed = subprocess.run(
        [str(injector_exe), '--stdin'],
        input=json.dumps(stdin_payload),
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=proc_timeout,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    lines = [line.strip() for line in (completed.stdout or '').splitlines() if line.strip()]
    if not lines:
        detail = (completed.stderr or '').strip() or f'v8inject exited with code {completed.returncode}'
        raise AttachmentError('ATTACHMENT_ERROR', detail)
    try:
        envelope = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        raise AttachmentError('ATTACHMENT_ERROR', f'Malformed v8inject output: {exc}') from exc

    if not envelope.get('ok'):
        raise AttachmentError(
            envelope.get('code') or 'ATTACHMENT_ERROR',
            envelope.get('error') or 'Native V8 injection failed',
        )

    raw_output = envelope.get('output') or ''
    try:
        value = json.loads(raw_output)
    except json.JSONDecodeError as exc:
        raise AttachmentError('EVALUATION_FAILED', f'Bootstrap script returned non-JSON: {raw_output[:200]}') from exc

    if not value.get('installed'):
        raise AttachmentError(
            value.get('code') or 'ATTACHMENT_ERROR',
            value.get('reason') or value.get('error') or 'Native helper evaluation failed',
        )
    return value


def spawn_suspended(executable):
    create_suspended = getattr(subprocess, 'CREATE_SUSPENDED', 0x00000004)
    create_no_window = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    proc = subprocess.Popen(
        [str(executable)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=create_suspended | create_no_window,
    )
    return proc.pid


def resume_process(pid):
    if os.name != 'nt':
        return
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    ntdll = ctypes.WinDLL('ntdll')
    kernel.OpenProcess.argtypes = [_w.DWORD, _w.BOOL, _w.DWORD]
    kernel.OpenProcess.restype = _w.HANDLE
    kernel.CloseHandle.argtypes = [_w.HANDLE]
    ntdll.NtResumeProcess.argtypes = [_w.HANDLE]
    ntdll.NtResumeProcess.restype = _w.LONG
    handle = kernel.OpenProcess(0x0800, False, int(pid))  # PROCESS_SUSPEND_RESUME
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        status = ntdll.NtResumeProcess(handle)
        if status < 0:
            raise AttachmentError('ATTACHMENT_ERROR', f'NtResumeProcess failed with NTSTATUS 0x{status & 0xFFFFFFFF:08x}')
    finally:
        kernel.CloseHandle(handle)


def report(selected, phase, **details):
    return request('report', {'app': selected['app'], 'binding': selected['binding'],
                              'phase': phase, 'details': details})
