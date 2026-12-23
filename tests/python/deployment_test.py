import hashlib
import json
from pathlib import Path
import tempfile
import subprocess
import unittest
from unittest import mock

from deployment import initialize, check_compatibility


class DeploymentTest(unittest.TestCase):
    def test_clean_install_and_reinstall_preserve_local_policy_and_protection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'checkout with spaces'
            home = Path(directory) / 'home'
            writable = Path(directory) / 'work'
            writable.mkdir()
            initialize(root, home, [str(writable)], ['protected'])
            settings = home / '.desktop-session-bridge/settings.json'
            self.assertEqual(json.loads(settings.read_text())['defaultSandboxMode'], 'workspace-write')
            local = {'allowedWritableRoots': [str(writable.resolve())], 'defaultSandboxMode': 'read-only', 'custom': 1}
            settings.write_text(json.dumps(local))
            threads = settings.parent / 'threads.json'
            threads.write_text('{"threads":{"keep":{}}}')
            initialize(root, home, [str(writable)], ['second'])
            self.assertEqual(json.loads(settings.read_text()), local)
            self.assertEqual(threads.read_text(), '{"threads":{"keep":{}}}')
            self.assertEqual(json.loads((root / 'runtime/router/protected-threads.json').read_text())['threadIds'], ['protected', 'second'])

    def test_invalid_or_conflicting_policy_does_not_create_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            root, home = Path(directory) / 'repo', Path(directory) / 'home'
            with self.assertRaises(ValueError):
                initialize(root, home, ['relative'])
            self.assertFalse(root.exists())
            settings = home / '.desktop-session-bridge/settings.json'
            settings.parent.mkdir(parents=True)
            settings.write_text('{"allowedWritableRoots":[]}')
            with self.assertRaisesRegex(ValueError, 'differs'):
                initialize(root, home, [directory])
            self.assertFalse(root.exists())

    def test_both_codex_manifests_and_claude_hashes_are_checked_without_attachment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            executables = []
            for app, manifests in [('codex', ['codex-execution-compatibility.json', 'codex-mcp-compatibility.json']),
                                   ('claude', ['claude-attach-compatibility.json'])]:
                base = root / app
                (base / 'resources').mkdir(parents=True)
                executable = base / 'app.exe'
                executable.write_bytes(app.encode())
                (base / 'chrome.dll').write_bytes(b'chrome')
                (base / 'resources/app.asar').write_bytes(b'asar')
                manifest = {key: hashlib.sha256(data).hexdigest() for key, data in
                            [('executableSha256', app.encode()), ('chromeSha256', b'chrome'), ('asarSha256', b'asar')]}
                for name in manifests:
                    (root / name).write_text(json.dumps(manifest))
                executables.append(executable)
            self.assertFalse(check_compatibility(root, *executables)['attached'])
            manifest_file = root / 'codex-mcp-compatibility.json'
            manifest = json.loads(manifest_file.read_text())
            manifest['executableSha256'] = 'invalid'
            manifest_file.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, 'codex-mcp-compatibility'):
                check_compatibility(root, *executables)

    def test_a_build_without_a_package_installs_but_other_failures_still_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'compat').mkdir()
            (root / 'compat/catalog.json').write_text('{}')
            answer = lambda **value: subprocess.CompletedProcess([], 1 if 'error' in value else 0, json.dumps(value), '')
            unknown = answer(error='No validated codex profile matches', code='BUILD_UNSUPPORTED')
            known = answer(app='claude', hashesValidated=True)
            with mock.patch('deployment.source_file', lambda root, name: root / name), \
                    mock.patch('deployment.subprocess.run', side_effect=[unknown, known]):
                result = check_compatibility(root, 'codex.exe', 'claude.exe')
            self.assertEqual(result['apps'][0], {'app': 'codex', 'executable': 'codex.exe', 'hashesValidated': False, 'interfaceCheckNeeded': True})
            self.assertTrue(result['apps'][1]['hashesValidated'])
            self.assertFalse(result['attached'])
            revoked = answer(error='Selected compatibility profile was revoked', code='PROFILE_REVOKED')
            with mock.patch('deployment.source_file', lambda root, name: root / name), \
                    mock.patch('deployment.subprocess.run', side_effect=[revoked]):
                with self.assertRaisesRegex(ValueError, 'revoked'):
                    check_compatibility(root, 'codex.exe', 'claude.exe')


if __name__ == '__main__':
    unittest.main()
