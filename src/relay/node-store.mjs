// This machine's relay state under runtime/relay (docs/multi-node-relay.md §13).
// Private keys are DPAPI-protected (current Windows user) and never printed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJson, writeJson } from '../lib/json-storage.mjs';
import { generateNodeIdentity, loadNodeKeys } from './keys.mjs';
import { verifyChain } from './roster.mjs';
import { validateExposure } from './exposure.mjs';

const DPAPI = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$i=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($i);$o=[Security.Cryptography.ProtectedData]::%OP%($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($o))`;
const toStd = text => text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4);
const toUrl = text => text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function dpapi(operation, value) {
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI.replace('%OP%', operation)],
    { input: toStd(value), windowsHide: true, timeout: 30000, encoding: 'utf8' });
  return toUrl(output.trim());
}
export const dpapiProtector = { scheme: 'dpapi-user', protect: value => dpapi('Protect', value), unprotect: value => dpapi('Unprotect', value) };
// Only for tests and non-Windows development.
export const plainProtector = { scheme: 'none', protect: value => value, unprotect: value => value };

export class NodeStore {
  constructor(directory, { protector = process.platform === 'win32' ? dpapiProtector : plainProtector } = {}) {
    this.directory = directory; this.protector = protector;
    this.files = {
      config: path.join(directory, 'config.json'), identity: path.join(directory, 'identity.json'),
      roster: path.join(directory, 'roster'), exposure: path.join(directory, 'exposure.json'),
      status: path.join(directory, 'status.json'), heartbeat: path.join(directory, 'heartbeat.json'),
      audit: path.join(directory, 'audit.jsonl'),
    };
  }
  config() { return readJson(this.files.config, null); }
  writeConfig(config) {
    if (!/^wss?:\/\//.test(config.relayUrl ?? '')) throw new Error('relayUrl must be a ws:// or wss:// URL');
    if (!/^https?:\/\/[^/]+$/.test(config.relayOrigin ?? '')) throw new Error('relayOrigin must be an origin such as https://relay.example.net');
    fs.mkdirSync(this.directory, { recursive: true });
    writeJson(this.files.config, config);
  }
  hasIdentity() { return fs.existsSync(this.files.identity); }
  async createIdentity(name) {
    if (this.hasIdentity()) throw new Error('This machine already has a relay identity; run relay reset first');
    const identity = await generateNodeIdentity(name);
    fs.mkdirSync(this.directory, { recursive: true });
    writeJson(this.files.identity, {
      version: 1, public: identity.public,
      secret: { protection: this.protector.scheme, sign: this.protector.protect(identity.secret.sign), box: this.protector.protect(identity.secret.box) },
    });
    try { fs.chmodSync(this.files.identity, 0o600); } catch {}
    return identity.public;
  }
  publicIdentity() { return readJson(this.files.identity, null)?.public ?? null; }
  async keys() {
    const stored = readJson(this.files.identity);
    if (stored.secret.protection !== this.protector.scheme) throw new Error(`identity is protected with ${stored.secret.protection}, not ${this.protector.scheme}`);
    return loadNodeKeys({ public: stored.public, secret: { sign: this.protector.unprotect(stored.secret.sign), box: this.protector.unprotect(stored.secret.box) } });
  }
  chain() {
    if (!fs.existsSync(this.files.roster)) return [];
    return fs.readdirSync(this.files.roster).filter(name => /^\d+\.json$/.test(name))
      .sort((a, b) => parseInt(a) - parseInt(b)).map(name => readJson(path.join(this.files.roster, name)));
  }
  // Writes verified roster versions; callers verify before saving.
  saveRosters(signedList) {
    fs.mkdirSync(this.files.roster, { recursive: true });
    for (const signed of signedList) writeJson(path.join(this.files.roster, `${signed.roster.version}.json`), signed);
  }
  async verifiedRoster() {
    const chain = this.chain();
    if (!chain.length) return null;
    const signCounts = {};
    return { ...await verifyChain(chain, { signCounts }), signCounts };
  }
  exposure() { return validateExposure(readJson(this.files.exposure, null)); }
  audit(event) {
    fs.mkdirSync(this.directory, { recursive: true });
    fs.appendFileSync(this.files.audit, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  }
  reset() {
    for (const file of [this.files.identity, this.files.config, this.files.status, this.files.heartbeat]) fs.rmSync(file, { force: true });
    fs.rmSync(this.files.roster, { recursive: true, force: true });
  }
}
