"""Attach the selected, coordinator-validated helper via the native V8 host."""
import sys as _bridge_sys
from pathlib import Path as _BridgePath
_bridge_sys.path.insert(0, str(_BridgePath(__file__).resolve().parents[1] / 'lib'))
from bridge_paths import ROOT
import json
import sys
import time
from attachment_runtime import (
    AttachmentError,
    compile_payload,
    evaluate_v8_payload,
    request,
    resume_process,
)
from desktop_inventory import attach_pid


def _resolve_target_pid(main_pid, host, resume):
    if host is None:
        return main_pid, resume
    if resume:
        # The utility host process is forked only after the main process resumes.
        resume_process(main_pid)
        deadline = time.monotonic() + 15.0
        last_error = None
        while time.monotonic() < deadline:
            try:
                return attach_pid(main_pid, host), False
            except Exception as err:
                last_error = err
                time.sleep(0.2)
        raise AttachmentError('ATTACHMENT_ERROR', str(last_error or f'Timed out waiting for {host} process'))
    return attach_pid(main_pid, host), False


def attach(selected, kind, resume=False):
    request('validate', selected)
    source = compile_payload(selected, kind)
    main_pid = selected['runningBuild']['pid']
    host = selected['profile']['manifests'][kind].get('host')
    try:
        target_pid, should_resume = _resolve_target_pid(main_pid, host, resume)
        evaluate_v8_payload(
            target_pid,
            source,
            selected['app'],
            timeout_ms=45000,
            resume=should_resume,
            root=ROOT,
        )
    finally:
        if resume:
            try:
                resume_process(main_pid)
            except Exception:
                pass
    return {'installed': True, 'pid': main_pid, 'globalConfigTouched': False}


if __name__ == '__main__':
    try:
        print(json.dumps(attach(json.load(sys.stdin), sys.argv[1])))
    except Exception as error:
        print(json.dumps({'installed': False, 'code': getattr(error, 'code', 'ATTACHMENT_ERROR'), 'error': str(error)}))
        sys.exit(1)
