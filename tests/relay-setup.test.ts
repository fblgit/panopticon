/**
 * Tests for remote-mode relay forwarding and Claude settings token storage.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayServer } from '../src/relay.js';
import { ensureLocalSetup, writeClaudeSettingsToken } from '../src/cli.js';
import { CONFIG_FILE, loadConfig } from '../src/config.js';

interface Seen { method: string; url: string; auth: string; body: string }

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

describe('relay', () => {
  const seen: Seen[] = [];
  let upstream: Server;
  let relay: Server;
  let relayPort: number;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization ?? '',
          body: Buffer.concat(chunks).toString('utf-8'),
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end('{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"x"}}');
      });
    });
    const upstreamPort = await listen(upstream);

    relay = createRelayServer({
      port: 0,
      localToken: 'local-tok',
      remoteUrl: `http://127.0.0.1:${upstreamPort}/`,
      remoteToken: 'remote-tok',
    });
    relayPort = await listen(relay);
  });

  afterAll(() => {
    relay.close();
    upstream.close();
  });

  it('forwards path, body and status, swapping in the remote token', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/hooks/session-start`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local-tok', 'Content-Type': 'application/json' },
      body: '{"session_id":"s1"}',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'x' } });
    const last = seen.at(-1)!;
    expect(last.method).toBe('POST');
    expect(last.url).toBe('/hooks/session-start');
    expect(last.auth).toBe('Bearer remote-tok');
    expect(last.body).toBe('{"session_id":"s1"}');
  });

  it('rejects requests without the local token and does not forward them', async () => {
    const before = seen.length;
    const res = await fetch(`http://127.0.0.1:${relayPort}/hooks/stop`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(seen.length).toBe(before);
  });

  it('forwards /health without a local token', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/health`);
    expect(res.status).toBe(201);
    expect(seen.at(-1)!.url).toBe('/health');
  });

  it('returns 502 when the remote is unreachable', async () => {
    const dead = createRelayServer({
      port: 0, localToken: 't', remoteUrl: 'http://127.0.0.1:1', remoteToken: '', timeoutMs: 2000,
    });
    const port = await listen(dead);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/hooks/stop`, {
        method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{}',
      });
      expect(res.status).toBe(502);
    } finally {
      dead.close();
    }
  });
});

// CONFIG_FILE lives in the sandboxed HOME (tests/setup/isolate-home.ts).
describe('ensureLocalSetup', () => {
  it('generates a token, saves config 0600 and writes Claude settings on first run; idempotent after', () => {
    rmSync(CONFIG_FILE, { force: true });
    const dir = mkdtempSync(join(tmpdir(), 'pano-auto-'));
    try {
      const settings = join(dir, 'settings.json');

      const first = ensureLocalSetup(settings);
      expect(first.settingsWritten).toBe(true);
      expect(first.token).toMatch(/^[0-9a-f]{32,}$/);
      expect(loadConfig().authToken).toBe(first.token);
      expect(statSync(CONFIG_FILE).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(settings, 'utf-8')).env.PANOPTICON_TOKEN).toBe(first.token);

      const second = ensureLocalSetup(settings);
      expect(second.settingsWritten).toBe(false);
      expect(second.token).toBe(first.token);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(CONFIG_FILE, { force: true });
    }
  });
});

describe('writeClaudeSettingsToken', () => {
  it('adds env.PANOPTICON_TOKEN and preserves other settings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pano-settings-'));
    try {
      const file = join(dir, 'settings.json');
      writeFileSync(file, JSON.stringify({ model: 'opus', env: { FOO: 'bar' } }));
      writeClaudeSettingsToken(file, 'tok-1');
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({
        model: 'opus',
        env: { FOO: 'bar', PANOPTICON_TOKEN: 'tok-1' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the file when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pano-settings-'));
    try {
      const file = join(dir, 'nested', 'settings.json');
      writeClaudeSettingsToken(file, 'tok-2');
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ env: { PANOPTICON_TOKEN: 'tok-2' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an unparseable settings file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pano-settings-'));
    try {
      const file = join(dir, 'settings.json');
      writeFileSync(file, '{ not json');
      expect(() => writeClaudeSettingsToken(file, 'tok-3')).toThrow(/not valid JSON/);
      expect(readFileSync(file, 'utf-8')).toBe('{ not json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
