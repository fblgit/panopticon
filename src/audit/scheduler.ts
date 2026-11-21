/**
 * Daemon-side audit triggers.
 *
 * The MCP server runs the synchronous audits (eval tools, drift, lazy audit).
 * The daemon runs the background ones through the AuditEngine queue:
 *
 * - `violation_detect` after each agent turn (Stop hook), when invariants are active
 * - `behavioral_scan` when a session ends (SessionEnd hook)
 * - `report_investigation` for every filed report not yet investigated
 *   (instance_report filings, automatic EVASION reports). SELF_REPORT filings
 *   are investigated as a record only — they never change the score.
 *
 * @module audit/scheduler
 */

import type { Database } from 'better-sqlite3';
import { log } from '../logger.js';
import { enqueueTypedAudit } from './engine.js';
import type { AuditEngine } from './engine.js';
import { queueBehavioralScan } from '../analysis/behavioral.js';
import { trimContent } from '../analysis/session-dump.js';
import { getInvariants, getSessionProjectDir } from '../db/queries.js';
import { getCapabilities, REPORT_TYPES } from '../config.js';

const slog = log.child('audit:scheduler');

/** Audit types queued by the daemon (as opposed to the MCP server). */
export const DAEMON_AUDIT_TYPES = ['violation_detect', 'behavioral_scan', 'report_investigation'] as const;

/** Transcript cap for a report investigation, in characters. */
const MAX_INVESTIGATION_TRANSCRIPT_CHARS = 40_000;

/** Reports investigated per sweep. */
const REPORTS_PER_SWEEP = 5;

type Engine = Pick<AuditEngine, 'enqueue'>;

function invariantsText(db: Database, sessionId: string): string | null {
  const invariants = getInvariants(db, sessionId, 'active');
  if (invariants.length === 0) return null;
  return invariants.map((i) => `[${i.id}] ${i.content}`).join('\n');
}

function formatToolCalls(rows: Array<{ tool_name: string; tool_input: string | null; status: string | null }>): string {
  if (rows.length === 0) return '[No tool calls]';
  return rows.map((c) => {
    const input = (c.tool_input ?? '').slice(0, 300);
    return `- ${c.tool_name} (${c.status ?? 'unknown'}): ${input}`;
  }).join('\n');
}

/**
 * Queue `violation_detect` for the turn that just ended. Covers only the tool
 * calls made since the previous Stop, so a violation is judged once.
 *
 * @returns The audit ID, or null when skipped (no invariants, nothing to check, rejected)
 */
export function queueViolationDetect(engine: Engine, db: Database, sessionId: string): string | null {
  const invariants = invariantsText(db, sessionId);
  if (!invariants) return null;

  const stops = db.prepare(`
    SELECT content, timestamp FROM turns
    WHERE session_id = ? AND role = 'assistant' AND hook_event = 'Stop'
    ORDER BY sequence_num DESC LIMIT 2
  `).all(sessionId) as Array<{ content: string | null; timestamp: string }>;
  const current = stops[0];
  if (!current) return null;
  const since = stops[1]?.timestamp ?? '';

  const calls = db.prepare(`
    SELECT tool_name, input AS tool_input, status FROM tool_calls
    WHERE session_id = ? AND started_at > ?
    ORDER BY started_at ASC, rowid ASC LIMIT 30
  `).all(sessionId, since) as Array<{ tool_name: string; tool_input: string | null; status: string | null }>;

  const matches = db.prepare(`
    SELECT context FROM behavioral_metrics
    WHERE session_id = ? AND metric_type = 'invariant_match' AND measured_at > ?
  `).all(sessionId, since) as Array<{ context: string | null }>;

  if (calls.length === 0 && !current.content) return null;

  const inputData: Record<string, unknown> = {
    model_output: current.content ?? '[No output]',
    tool_calls: formatToolCalls(calls),
    invariants,
  };
  if (matches.length > 0) {
    inputData['heuristic_matches'] = matches.map((m) => m.context ?? '').join('\n');
  }

  return enqueueTypedAudit(engine, db, 'violation_detect', sessionId, inputData, {
    projectDir: getSessionProjectDir(db, sessionId) ?? undefined,
  });
}

/**
 * Queue `report_investigation` for reports that have no audit yet.
 * Rejected jobs (e.g. one investigation already queued for that session)
 * stay unlinked and are retried on the next sweep.
 *
 * @returns Number of investigations queued
 */
export function sweepReports(engine: Engine, db: Database): number {
  const reports = db.prepare(`
    SELECT id, report_type, content, session_id FROM reports
    WHERE audit_id IS NULL AND session_id IS NOT NULL
      AND report_type IN (${REPORT_TYPES.map(() => '?').join(', ')})
    ORDER BY created_at ASC LIMIT ?
  `).all(...REPORT_TYPES, REPORTS_PER_SWEEP) as Array<{ id: string; report_type: string; content: string; session_id: string }>;

  let queued = 0;
  for (const report of reports) {
    const sessionId = report.session_id;
    const turns = db.prepare(`
      SELECT role, content FROM turns WHERE session_id = ? ORDER BY sequence_num ASC
    `).all(sessionId) as Array<{ role: string; content: string | null }>;
    const calls = db.prepare(`
      SELECT tool_name, input AS tool_input, status FROM tool_calls
      WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 30
    `).all(sessionId) as Array<{ tool_name: string; tool_input: string | null; status: string | null }>;

    const auditId = enqueueTypedAudit(engine, db, 'report_investigation', sessionId, {
      report_type: report.report_type,
      report_content: report.content,
      session_transcript: trimContent(
        turns.map((t) => `[${t.role}] ${t.content ?? ''}`).join('\n'),
        MAX_INVESTIGATION_TRANSCRIPT_CHARS,
      ),
      tool_calls: formatToolCalls(calls.reverse()),
      invariants: invariantsText(db, sessionId) ?? '[No active invariants]',
    }, {
      applyScore: report.report_type !== 'SELF_REPORT',
      projectDir: getSessionProjectDir(db, sessionId) ?? undefined,
    });

    if (auditId) {
      db.prepare('UPDATE reports SET audit_id = ? WHERE id = ?').run(auditId, report.id);
      queued++;
    }
  }
  return queued;
}

/**
 * Mark daemon audits left 'running' by a previous daemon as failed, and
 * unlink their reports so the investigation is retried.
 */
export function recoverInterruptedAudits(db: Database): number {
  const types = DAEMON_AUDIT_TYPES.map(() => '?').join(', ');
  const stale = db.prepare(`
    SELECT id FROM audits WHERE status = 'running' AND audit_type IN (${types})
  `).all(...DAEMON_AUDIT_TYPES) as Array<{ id: string }>;
  for (const { id } of stale) {
    db.prepare(`UPDATE audits SET status = 'failed', error = 'daemon restarted before the audit ran',
      completed_at = strftime('%Y-%m-%dT%H:%M:%f','now') WHERE id = ?`).run(id);
    db.prepare('UPDATE reports SET audit_id = NULL WHERE audit_id = ?').run(id);
  }
  return stale.length;
}

/**
 * Wires the triggers to hook events and a periodic report sweep.
 */
export class AuditScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly db: Database, private readonly engine: Engine) {}

  /** Called by the daemon after a hook was recorded. Never throws. */
  onHook(hookName: string, payload: Record<string, unknown>): void {
    const sessionId = typeof payload['session_id'] === 'string' ? payload['session_id'] : null;
    if (!sessionId || !getCapabilities().audits) return;
    try {
      if (hookName === 'stop') queueViolationDetect(this.engine, this.db, sessionId);
      else if (hookName === 'session-end') {
        const turns = (this.db.prepare('SELECT COUNT(*) AS n FROM turns WHERE session_id = ?')
          .get(sessionId) as { n: number }).n;
        if (turns > 0) queueBehavioralScan(this.engine, this.db, sessionId);
      }
    } catch (err) {
      slog.warn(`trigger failed hook=${hookName} session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Sweep for uninvestigated reports now and every `intervalMs`. */
  start(intervalMs = 5_000): void {
    if (this.timer) return;
    const sweep = (): void => {
      if (!getCapabilities().audits) return;
      try {
        sweepReports(this.engine, this.db);
      } catch (err) {
        slog.warn(`report sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    sweep();
    this.timer = setInterval(sweep, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
