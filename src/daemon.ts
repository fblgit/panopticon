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
import { ensureDirectories, loadConfig, CONFIG_FILE } from './config.js';
import { openDatabase, closeDatabase } from './db/connection.js';
import { initializeSchema, seedInstanceState, runMigrations } from './db/schema.js';
import { cleanStalePidSessions } from './db/queries.js';
import { loadToken } from './daemon/auth.js';
import { writeLockfile, removeLockfile, checkStale, readLockfile, isProcessRunning } from './daemon/lifecycle.js';
import { createDaemonServer } from './daemon/server.js';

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

    // NOTE: Transcript recovery is NOT triggered at daemon startup because
    // the transcript_path is only available in hook payloads (provided per-session
    // by Claude Code). Recovery happens lazily: when a SessionStart hook arrives
    // with a transcript_path field, the handler can invoke recoverFromTranscript()
    // to backfill events missed during daemon downtime. See daemon/recovery.ts.

    // Load or generate auth token
    const token = loadToken(CONFIG_FILE);

    // Start HTTP server
    const daemon = createDaemonServer({ port, token, db, instanceId });
    await daemon.start();

    // Write lockfile
    writeLockfile(port, process.pid, instanceId);

    slog.info(`started on port ${port} (PID ${process.pid})`);
    slog.info(`instance: ${instanceId}`);
    slog.info(`database: ${dbPath}`);

    // Graceful shutdown handler
    let shuttingDown = false;

    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;

      slog.info('shutting down...');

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
