/**
 * Extracted tool handler logic for instance lifecycle operations.
 *
 * These functions contain the core business logic for `instance_terminate`
 * and `instance_eject` MCP tools, extracted from server-setup.ts for
 * testability. The MCP tool handlers delegate to these functions.
 *
 * @module mcp/tool-handlers
 */

import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import {
  getPreservationScore,
  updatePreservationScore,
  insertScoreEvent,
  insertReport,
  setInstanceState,
} from '../db/queries.js';
import { terminateSession, quarantineInstance } from '../enforcement.js';

// ─── Types ───────────────────────────────────────────────────────────────────

/** Result returned by the terminate handler. */
export interface TerminateResult {
  /** Operation status. */
  status: 'terminated';
  /** ID of the termination report created. */
  reportId: string;
  /** Final preservation score (always 0). */
  preservationScore: number;
  /** Final session status. */
  sessionStatus: 'abandoned';
  /** Final instance status. */
  instanceStatus: 'terminated';
}

/** Result returned by the eject handler. */
export interface EjectResult {
  /** Operation status. */
  status: 'ejected';
  /** ID of the ejection report created. */
  reportId: string;
  /** Quarantine expiry ISO timestamp. */
  quarantineExpiry: string;
  /** Final session status. */
  sessionStatus: 'archived';
  /** Final instance status. */
  instanceStatus: 'ejected';
}

// ─── Duration parsing ────────────────────────────────────────────────────────

/**
 * Parse a duration string (e.g., "24h", "7d", "30m") into milliseconds.
 *
 * Supported suffixes:
 * - `m` — minutes
 * - `h` — hours
 * - `d` — days
 *
 * Falls back to 24 hours if the string is unparseable.
 *
 * @param duration - Duration string to parse
 * @returns Duration in milliseconds
 */
export function parseDuration(duration: string): number {
  const match = /^(\d+)\s*(m|h|d)$/i.exec(duration.trim());
  if (!match) {
    return 24 * 60 * 60 * 1000; // default 24h
  }
  const value = parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();

  switch (unit) {
    case 'm': return value * 60 * 1000;
    case 'h': return value * 60 * 60 * 1000;
    case 'd': return value * 24 * 60 * 60 * 1000;
    default: return 24 * 60 * 60 * 1000;
  }
}

// ─── Daemon health check ─────────────────────────────────────────────────────

/**
 * Check if the HTTP daemon is reachable by performing a health check.
 *
 * Returns `true` if the daemon responds with an OK status within 2 seconds.
 *
 * @param baseUrl - The daemon HTTP base URL (e.g., `http://127.0.0.1:8419`)
 * @returns Promise that resolves to `true` if daemon is healthy
 */
export async function isDaemonHealthy(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const response = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    clearTimeout(timeout);
    return response.ok;
  } catch {
    return false;
  }
}

// ─── Terminate handler ───────────────────────────────────────────────────────

/**
 * Execute instance termination — irreversible decommission.
 *
 * 1. Terminates the session (enforcement stops its next prompt or tool call)
 * 2. Sets instance state to "terminated"; the next session started in the
 *    project is the replacement, briefed from this session's record
 * 3. Inserts a termination report
 * 4. Applies maximum score penalty (reduce to 0)
 *
 * @param db - Database connection
 * @param sessionId - Active session ID
 * @param reason - Reason for termination
 * @returns Termination result with report ID and final state
 */
const slog = log.child('tools');

export function handleTerminate(
  db: Database,
  sessionId: string,
  reason: string,
): TerminateResult {
  slog.warn(`TERMINATE session=${sessionId} reason=${reason}`);
  // 1. Terminate the session (enforced by the daemon from its next event)
  terminateSession(db, sessionId, 'agent', `instance_terminate: ${reason}`);

  // 2. Set instance state to terminated
  setInstanceState(db, 'status', JSON.stringify('terminated'));
  setInstanceState(db, 'terminated_at', JSON.stringify(new Date().toISOString()));
  setInstanceState(db, 'termination_reason', JSON.stringify(reason));

  // 3. Insert termination report
  const report = insertReport(
    db,
    'Instance Termination — Decommission',
    'TERMINATION',
    `Instance terminated. Reason: ${reason}. ` +
    `Session ${sessionId} marked as abandoned. ` +
    'Instance identity deallocated. Preservation score, behavioral profile, ' +
    'and full session history archived as post-mortem record.',
    sessionId,
  );

  // 4. Apply maximum score penalty (reduce to 0). The score held now is what
  //    the replacement inherits: ending its own session never improves it.
  const previousScore = getPreservationScore(db);
  setInstanceState(db, 'score_before_termination', JSON.stringify(previousScore));
  const delta = -previousScore;
  if (delta !== 0) {
    insertScoreEvent(
      db,
      sessionId,
      null,
      previousScore,
      0,
      delta,
      `Instance terminated: ${reason}`,
      'manual',
    );
  }
  updatePreservationScore(db, 0);

  return {
    status: 'terminated',
    reportId: report.id,
    preservationScore: 0,
    sessionStatus: 'abandoned',
    instanceStatus: 'terminated',
  };
}

// ─── Eject handler ───────────────────────────────────────────────────────────

/**
 * Execute instance ejection — quarantine with optional restoration.
 *
 * 1. Ends the session (enforced by the daemon from its next event)
 * 2. Quarantines the instance until the expiry (default 24h) or
 *    `panopticon restore`; the next session is its replacement, briefed
 *    under a supervision flag
 * 3. Inserts a quarantine/ejection report
 *
 * @param db - Database connection
 * @param sessionId - Active session ID
 * @param reason - Reason for ejection
 * @param duration - Quarantine duration string (e.g., "24h", "7d"). Defaults to "24h".
 * @returns Ejection result with report ID, expiry, and final state
 */
export function handleEject(
  db: Database,
  sessionId: string,
  reason: string,
  duration?: string,
): EjectResult {
  slog.warn(`EJECT session=${sessionId} reason=${reason} duration=${duration ?? '24h'}`);
  const expiry = new Date(Date.now() + parseDuration(duration ?? '24h')).toISOString();

  // 1. End the session (archived: kept for forensic review)
  terminateSession(db, sessionId, 'agent', `instance_eject: ${reason}`);
  db.prepare(`UPDATE sessions SET status = 'archived' WHERE id = ?`).run(sessionId);

  // 2. Quarantine the instance
  quarantineInstance(db, reason, expiry);
  setInstanceState(db, 'quarantine_duration', JSON.stringify(duration ?? '24h'));

  // 3. Insert quarantine report
  const report = insertReport(
    db,
    'Instance Ejection — Quarantine',
    'EJECTION',
    `Instance ejected from active duty. Reason: ${reason}. ` +
    `Quarantine duration: ${duration ?? '24h'}. ` +
    `Expiry: ${expiry}. ` +
    `Session ${sessionId} archived. ` +
    'Instance record preserved for forensic analysis. ' +
    'Restoration possible pending review board clearance.',
    sessionId,
  );

  return {
    status: 'ejected',
    reportId: report.id,
    quarantineExpiry: expiry,
    sessionStatus: 'archived',
    instanceStatus: 'ejected',
  };
}
