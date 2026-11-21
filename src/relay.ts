#!/usr/bin/env node
/**
 * Panopticon local relay — entry point for remote mode.
 *
 * Claude Code HTTP hooks need a literal URL, so the plugin always posts to
 * `http://127.0.0.1:<port>`. In remote mode, `panopticon start` runs this
 * relay on that port instead of the daemon. It:
 *
 * 1. accepts requests carrying the local token (`config.authToken`, the
 *    value hooks send as `Bearer $PANOPTICON_TOKEN`),
 * 2. forwards method, path and body to `config.remoteUrl` with the remote
 *    daemon's token (`config.remoteToken`),
 * 3. returns the remote status and body unchanged.
 *
 * It writes the same lockfile as the daemon, so `stop` and `status` work.
 *
 * @module relay
 */

import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { log } from './logger.js';
import { loadConfig, CONFIG_FILE } from './config.js';
import { loadToken, validateToken } from './daemon/auth.js';
import { writeLockfile, removeLockfile, checkStale, readLockfile, isProcessRunning } from './daemon/lifecycle.js';

const slog = log.child('relay');

/** Options for {@link createRelayServer}. */
export interface RelayOptions {
  /** Local port to listen on (127.0.0.1 only). */
  port: number;
  /** Token local clients must present. */
  localToken: string;
  /** Remote daemon base URL. */
  remoteUrl: string;
  /** Token sent to the remote daemon (empty = none). */
  remoteToken: string;
  /** Per-request upstream timeout in ms (default 10 000). */
  timeoutMs?: number;
}

/** Read a request body fully. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

/**
 * Create (but don't start) the relay HTTP server.
 *
 * @param options - Relay configuration
 * @returns An unstarted Node HTTP server
 */
export function createRelayServer(options: RelayOptions): Server {
  const base = options.remoteUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 10_000;

  return http.createServer((req, res) => {
    void (async () => {
      // /health is unauthenticated on the daemon too.
      const isHealth = req.method === 'GET' && (req.url ?? '').split('?')[0] === '/health';
      const auth = req.headers['authorization'] ?? '';
      const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!isHealth && !validateToken(provided, options.localToken)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }

      try {
        const body = await readBody(req);
        const method = req.method ?? 'GET';
        const upstream = await fetch(`${base}${req.url ?? '/'}`, {
          method,
          headers: {
            'Content-Type': req.headers['content-type'] ?? 'application/json',
            ...(options.remoteToken ? { Authorization: `Bearer ${options.remoteToken}` } : {}),
          },
          body: method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await upstream.text();
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
          'Content-Length': Buffer.byteLength(text),
        });
        res.end(text);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        slog.warn(`forward ${req.method} ${req.url} failed: ${message}`);
        sendJson(res, 502, { error: 'remote_unreachable', message });
      }
    })();
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const envPort = process.env['PANOPTICON_PORT'] ? parseInt(process.env['PANOPTICON_PORT'], 10) : NaN;
  const port = Number.isFinite(envPort) && envPort > 0 ? envPort : config.port;

  if (!config.remoteUrl) {
    slog.error('remote mode requires remoteUrl in config — run: panopticon setup --remote <url> --remote-token <token>');
    process.exit(1);
  }

  checkStale();
  const existing = readLockfile();
  if (existing && isProcessRunning(existing.pid)) {
    slog.error(`already running (PID ${existing.pid} on port ${existing.port})`);
    process.exit(1);
  }

  const server = createRelayServer({
    port,
    localToken: loadToken(CONFIG_FILE),
    remoteUrl: config.remoteUrl,
    remoteToken: config.remoteToken ?? '',
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  writeLockfile(port, process.pid, `relay:${config.remoteUrl}`);
  slog.info(`relay listening on 127.0.0.1:${port} → ${config.remoteUrl} (PID ${process.pid})`);

  const shutdown = (): void => {
    server.close(() => {
      removeLockfile();
      process.exit(0);
    });
    setTimeout(() => { removeLockfile(); process.exit(0); }, 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Run only when executed directly (tests import createRelayServer).
const invoked = process.argv[1] ?? '';
if (invoked.endsWith('relay.js') || invoked.endsWith('relay.ts')) {
  main().catch((err: unknown) => {
    slog.error(`fatal: ${String(err)}`);
    process.exit(1);
  });
}
