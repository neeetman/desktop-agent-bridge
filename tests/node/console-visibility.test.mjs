import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sourcePath, PROJECT_ROOT } from '../../src/lib/paths.mjs';

// The renderer's timers skip hidden windows; showing the window again must refresh at once.
test('the console refreshes every status source when its window is shown again', () => {
  const source = fs.readFileSync(sourcePath(PROJECT_ROOT, 'src/console/renderer.js'), 'utf8');
  const handler = /document\.addEventListener\("visibilitychange", \(\) => \{([\s\S]*?)\n\}\);/.exec(source);
  assert.ok(handler, 'visibilitychange handler is registered');
  assert.match(handler[1], /if \(document\.hidden\) return;/);
  for (const call of ['queue()', 'maintenanceStatus()', 'loadRelay()', 'renderNav()', 'desktops()']) assert.ok(handler[1].includes(call), `refreshes ${call}`);
  assert.match(handler[1], /if \(!locked\(\)\) desktops\(\);/, 'desktop status stays locked during maintenance');
});
