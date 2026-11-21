/**
 * Panopticon HTTP daemon — entry point.
 *
 * This is the daemon's main entry, intended to be run as a separate
 * long-lived process. It:
 * - Parses CLI args for port override
 * - Computes instance ID
 * - Ensures directory structure
 * - Opens the database and initializes schema
 * - Loads/generates the auth token
 * - Checks for stale lockfiles
 * - Starts the HTTP server
 * - Writes a lockfile
 * - Handles SIGTERM/SIGINT for graceful shutdown
 *
 * @module daemon
 */

import { log } from './logger.js';
import { computeInstanceId } from './instance-id.js';
import { ensureDirectories, loadConfig, CONFIG_FILE, daemonAuditSlots } from './config.js';
import { openDatabase, closeDatabase } from './db/connection.js';
import { initializeSchema, seedInstanceState, runMigrations } from './db/schema.js';
import { cleanStalePidSessions } from './db/queries.js';
import { loadToken } from './daemon/auth.js';
import { writeLockfile, removeLockfile, checkStale, readLockfile, isProcessRunning } from './daemon/lifecycle.js';
import { createDaemonServer } from './daemon/server.js';
import { randomUUID } from 'node:crypto';
import { createSemaphore, executeAudit } from './audit/bridge.js';
import type { AuditBridge } from './audit/bridge.js';
import { AuditEngine } from './audit/engine.js';
import { AuditScheduler, recoverInterruptedAudits } from './audit/scheduler.js';

const slog = log.child('daemon');

// ── Global Error Handlers ────────────────────────────────────────────────────
process.on('unhandledRejection', (reason: unknown) => {
  slog.error(`unhandled rejection: ${String(reason)}`);
});

/**
 * Parse a `--port <N>` flag from process.argv.
 *
 * @returns The port number, or `undefined` if not provided
 */
function parsePortArg(): number | undefined {
  const idx = process.argv.indexOf('--port');
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  const val = parseInt(process.argv[idx + 1]!, 10);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

/**
 * Bridge for daemon-side audits: runs the auditor CLI with the daemon's
 * share of the subprocess slots.
 */
function createDaemonBridge(): AuditBridge {
  const semaphore = createSemaphore(daemonAuditSlots());
  return {
    async executeAudit(model, dataPayload, outputSchema, timeoutMs, agentName, projectDir, sessionId) {
      const result = await executeAudit({
        id: randomUUID(),
        type: 'daemon_async',
        model,
        agentName: agentName ?? 'panopticon-lazy-audit',
        dataPayload,
        outputSchema,
        timeoutMs,
        maxRetries: 1,
        projectDir,
        sessionId,
      }, semaphore);
      return {
        success: result.success,
        output: result.output ?? null,
        rawOutput: result.rawOutput ?? '',
        error: result.error ?? null,
        durationMs: result.durationMs,
        costUsd: result.costUsd ?? 0,
      };
    },
  };
}

/**
 * Main daemon startup sequence.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const envPort = process.env['PANOPTICON_PORT'] ? parseInt(process.env['PANOPTICON_PORT'], 10) : undefined;
  const port = parsePortArg() ?? (Number.isFinite(envPort) && envPort! > 0 ? envPort! : undefined) ?? config.port;
  const instanceId = computeInstanceId(config.provider);

  // Check for stale lockfile
  checkStale();

  // Refuse to start if another daemon is already running
  const existingLock = readLockfile();
  if (existingLock && isProcessRunning(existingLock.pid)) {
    slog.error(`daemon already running (PID ${existingLock.pid} on port ${existingLock.port})`);
    process.exit(1);
  }

  // Ensure directories and open database
  const dbPath = ensureDirectories(instanceId);
  const db = openDatabase(dbPath);

  try {
    // Initialize schema and run migrations
    initializeSchema(db);
    runMigrations(db);
    seedInstanceState(db, instanceId);

    // Clean stale PID→session mappings from previous runs
    cleanStalePidSessions(db);

    // Events missed while the daemon was down are recovered per session from
    // its transcript, on the session's first hook to this daemon run
    // (transcript_path is only known from hook payloads). See daemon/recovery.ts.

    // Load or generate auth token
    const token = loadToken(CONFIG_FILE);

    // Background audits: violation_detect after each turn, behavioral_scan at
    // session end, report_investigation for filed reports.
    const recovered = recoverInterruptedAudits(db);
    if (recovered > 0) slog.warn(`${recovered} audit(s) interrupted by a previous daemon marked failed`);
    const engine = new AuditEngine(db, createDaemonBridge());
    const scheduler = new AuditScheduler(db, engine);

    // Start HTTP server
    const host = process.env['PANOPTICON_HOST'] || config.host;
    const daemon = createDaemonServer({
      port, token, db, instanceId, host,
      onHook: (hookName, payload) => scheduler.onHook(hookName, payload),
    });
    await daemon.start();
    engine.start();
    scheduler.start();

    // Write lockfile
    writeLockfile(port, process.pid, instanceId);

    slog.info(`started on ${host}:${port} (PID ${process.pid})`);
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      slog.warn(`listening on ${host}: traffic is plain HTTP — put a TLS reverse proxy in front for remote clients`);
    }
    slog.info(`instance: ${instanceId}`);
    slog.info(`database: ${dbPath}`);

    // Graceful shutdown handler
    let shuttingDown = false;

    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;

      slog.info('shutting down...');
      scheduler.stop();
      engine.stop();

      daemon.stop()
        .then(() => {
          closeDatabase(db);
          removeLockfile();
          slog.info('stopped cleanly');
          process.exit(0);
        })
        .catch((err: unknown) => {
          slog.error(`shutdown error: ${String(err)}`);
          closeDatabase(db);
          removeLockfile();
          process.exit(1);
        });
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

  } catch (err) {
    closeDatabase(db);
    removeLockfile();
    throw err;
  }
}

main().catch((err: unknown) => {
  slog.error(`fatal: ${String(err)}`);
  process.exit(1);
});
