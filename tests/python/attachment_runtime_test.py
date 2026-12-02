import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from attachment_runtime import (
    AttachmentError,
    compile_payload,
    evaluate_v8_payload,
    request,
    v8host_binaries,
    wrap_canary_iife,
)
import native_attach_loader


class AttachmentRuntimeTest(unittest.TestCase):
    def test_coordinator_errors_keep_their_code(self):
        response = subprocess.CompletedProcess([], 1, json.dumps({'error': 'unknown build', 'code': 'BUILD_UNSUPPORTED'}), '')
        with patch('attachment_runtime.subprocess.run', return_value=response):
            with self.assertRaises(AttachmentError) as caught:
                request('resolve', {'app': 'codex'})
        self.assertEqual(caught.exception.code, 'BUILD_UNSUPPORTED')

    def test_compiled_payload_returns_application_iife_directly_without_frida_agent(self):
        with tempfile.TemporaryDirectory(prefix='bridge payload ') as directory:
            adapter = Path(directory)
            (adapter / 'codex-main-execution.cjs').write_text(
                'module.exports=function(root,config){return JSON.stringify({installed:true,root,binding:config.binding});};',
                encoding='utf8',
            )
            selected = {
                'app': 'codex',
                'adapterRoot': directory,
                'binding': {'installationId': 'fixture'},
                'profile': {'manifests': {'execution': {}}},
            }
            payload = compile_payload(selected, 'execution')
            response = subprocess.run(
                ['node', '-e', 'process.stdout.write(eval(process.argv[1]));', payload],
                capture_output=True,
                text=True,
                check=True,
            )
            value = json.loads(response.stdout)
            self.assertTrue(value['installed'])
            self.assertEqual(value['binding']['installationId'], 'fixture')

            (adapter / 'codex-main-execution.cjs').write_text(
                'module.exports=function(){throw Object.assign(Error("old installation"),{code:"IDENTITY_MISMATCH"});};',
                encoding='utf8',
            )
            payload = compile_payload(selected, 'execution')
            response = subprocess.run(
                ['node', '-e', 'process.stdout.write(eval(process.argv[1]));', payload],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(response.stdout)['code'], 'IDENTITY_MISMATCH')

    def test_wrap_canary_iife_captures_sync_exceptions_as_json(self):
        wrapped = wrap_canary_iife('(()=>{throw Object.assign(Error("boom"),{code:"CONTRACT_MISMATCH"});})()')
        response = subprocess.run(
            ['node', '-e', 'process.stdout.write(eval(process.argv[1]));', wrapped],
            capture_output=True,
            text=True,
            check=True,
        )
        parsed = json.loads(response.stdout)
        self.assertFalse(parsed['installed'])
        self.assertEqual(parsed['code'], 'CONTRACT_MISMATCH')
        self.assertIn('boom', parsed['reason'])

    def test_evaluate_v8_payload_parses_injector_envelope_and_maps_errors(self):
        with tempfile.TemporaryDirectory(prefix='v8host-bin-') as bin_dir, \
             tempfile.TemporaryDirectory(prefix='bridge-root-') as root_dir:
            bin_path = Path(bin_dir)
            (bin_path / 'v8inject.exe').write_bytes(b'MZ')
            (bin_path / 'v8host.dll').write_bytes(b'MZ')

            with patch.dict(os.environ, {'DESKTOP_BRIDGE_V8HOST_BIN_DIR': bin_dir}):
                exe, dll = v8host_binaries(root_dir)
                self.assertEqual(exe, bin_path / 'v8inject.exe')
                self.assertEqual(dll, bin_path / 'v8host.dll')

                ok_stdout = json.dumps({
                    'ok': True,
                    'pid': 4242,
                    'output': json.dumps({'installed': True, 'pid': 4242}),
                })
                with patch('attachment_runtime.subprocess.run', return_value=subprocess.CompletedProcess([], 0, ok_stdout, '')) as mocked:
                    value = evaluate_v8_payload(4242, '(()=>{})()', 'codex', timeout_ms=12000, root=root_dir)
                    self.assertTrue(value['installed'])
                    sent = json.loads(mocked.call_args.kwargs['input'])
                    self.assertEqual(sent['module'], 'chrome.dll')
                    self.assertEqual(sent['pid'], 4242)

                skipped_stdout = json.dumps({
                    'ok': True,
                    'pid': 4242,
                    'output': json.dumps({'installed': False, 'code': 'IDENTITY_MISMATCH', 'reason': 'stale binding'}),
                })
                with patch('attachment_runtime.subprocess.run', return_value=subprocess.CompletedProcess([], 0, skipped_stdout, '')):
                    with self.assertRaises(AttachmentError) as caught:
                        evaluate_v8_payload(4242, '(()=>{})()', 'claude', root=root_dir)
                    self.assertEqual(caught.exception.code, 'IDENTITY_MISMATCH')

                timeout_stdout = json.dumps({
                    'ok': False,
                    'code': 'NATIVE_CALLBACK_PENDING',
                    'error': 'Timed out waiting for V8 Integer::New execution',
                })
                with patch('attachment_runtime.subprocess.run', return_value=subprocess.CompletedProcess([], 1, timeout_stdout, '')):
                    with self.assertRaises(AttachmentError) as caught:
                        evaluate_v8_payload(4242, '(()=>{})()', 'codex', root=root_dir)
                    self.assertEqual(caught.exception.code, 'NATIVE_CALLBACK_PENDING')

    def test_native_attach_allows_app_server_host_child_process(self):
        selected = {
            'app': 'codex',
            'adapterRoot': 'D:/adapter',
            'binding': {'installationId': 'fixture'},
            'runningBuild': {'pid': 1000},
            'profile': {'manifests': {'execution': {'host': 'app-server-host'}}},
        }
        mod = native_attach_loader.module
        with patch.object(mod, 'request') as req_mock, \
             patch.object(mod, 'compile_payload', return_value='(()=>"{\\"installed\\":true}")()'), \
             patch.object(mod, 'attach_pid', return_value=2002) as pid_mock, \
             patch.object(mod, 'evaluate_v8_payload', return_value={'installed': True, 'pid': 2002}) as eval_mock:
            result = native_attach_loader.attach_selected(selected, 'execution')
            self.assertTrue(result['installed'])
            self.assertEqual(result['pid'], 1000)
            req_mock.assert_called_once_with('validate', selected)
            pid_mock.assert_called_once_with(1000, 'app-server-host')
            self.assertEqual(eval_mock.call_args.args[0], 2002)


if __name__ == '__main__':
    unittest.main()
