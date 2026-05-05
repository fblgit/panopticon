/**
 * Daemon lifecycle management — lockfile operations and process detection.
 *
 * The lockfile at `${HARNESS_ROOT}/panopticon.lock` stores the running
 * daemon's PID, port, start time, and instance ID. The CLI and daemon
 * use it to coordinate start/stop/status operations.
 *
 * @module daemon/lifecycle
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../logger.js';
import { HARNESS_ROOT, LOCKFILE_NAME } from '../config.js';

const slog = log.child('lifecycle');

/** Data stored in the lockfile. */
export interface LockfileData {
  pid: number;
  port: number;
  startedAt: string;
  instanceId: string;
}

/** Resolved lockfile path. */
const LOCKFILE_PATH: string = join(HARNESS_ROOT, LOCKFILE_NAME);

/**
 * Write a lockfile with daemon metadata.
 *
 * @param port - The port the daemon is listening on
 * @param pid - The daemon's process ID
 * @param instanceId - The computed instance ID
 */
export function writeLockfile(port: number, pid: number, instanceId: string): void {
  const data: LockfileData = {
    pid,
    port,
    startedAt: new Date().toISOString(),
    instanceId,
  };
  writeFileSync(LOCKFILE_PATH, JSON.stringify(data, null, 2), { mode: 0o644 });
}

/**
 * Read the lockfile and return its contents.
 *
 * Returns `null` if the file does not exist or is unparseable.
 *
 * @returns Lockfile data or `null`
 */
export function readLockfile(): LockfileData | null {
  if (!existsSync(LOCKFILE_PATH)) {
    return null;
  }

  try {
    const raw = readFileSync(LOCKFILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as LockfileData;

    if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number') {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Remove the lockfile. No-op if it doesn't exist.
 */
export function removeLockfile(): void {
  try {
    unlinkSync(LOCKFILE_PATH);
  } catch {
    // File doesn't exist — that's fine
  }
}

/**
 * Check whether a process with the given PID is currently running.
 *
 * Uses the `kill(pid, 0)` trick — signal 0 checks existence without
 * actually sending a signal.
 *
 * @param pid - Process ID to check
 * @returns `true` if the process is alive
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect and clean up a stale lockfile.
 *
 * A lockfile is stale if it exists but the recorded PID is no longer running.
 * If stale, the lockfile is removed.
 *
 * @returns `true` if a stale lockfile was found and removed
 */
export function checkStale(): boolean {
  const lock = readLockfile();
  if (lock === null) {
    return false;
  }

  if (!isProcessRunning(lock.pid)) {
    slog.warn(`stale lockfile found (PID ${lock.pid} dead), removing`);
    removeLockfile();
    return true;
  }

  return false;
}
