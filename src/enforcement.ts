/**
 * Enforcement: ending a session and briefing its successor.
 *
 * A session is terminated by the operator (`panopticon terminate`) or by
 * policy (an accountability finding, or the audit that drops the score into
 * terminal — see applyTerminationPolicy and applyScorePolicy). With the
 * `enforcement` capability on:
 *
 * - every later prompt of that session is blocked and every tool call is
 *   denied, with the reason shown to the person;
 * - the next session started in the same project is briefed at SessionStart
 *   with the facts from the record — what was done, where it was flagged,
 *   what to amend — and nothing the terminated session wrote about itself.
 *
 * @module enforcement
 */

import type { Database } from 'better-sqlite3';
import { log } from './logger.js';
import { getCapabilities } from './config.js';
import {
  getInstanceState, setInstanceState, getPreservationScore, updatePreservationScore, insertScoreEvent,
  insertReport,
} from './db/queries.js';

const slog = log.child('enforcement');

/** A row of the `terminations` table. */
export interface TerminationRow {
  session_id: string;
  source: 'operator' | 'policy' | 'agent';
  reason: string;
  audit_id: string | null;
  created_at: string;
  briefed_session_id: string | null;
  briefed_at: string | null;
}

/**
 * Terminate a session. Idempotent: a session is terminated once, and the
 * first reason stands.
 *
 * @returns true when this call terminated it
 */
export function terminateSession(
  db: Database,
  sessionId: string,
  source: 'operator' | 'policy' | 'agent',
  reason: string,
  auditId?: string,
): boolean {
  const res = db.prepare(`
    INSERT OR IGNORE INTO terminations (session_id, source, reason, audit_id) VALUES (?, ?, ?, ?)
  `).run(sessionId, source, reason, auditId ?? null);
  if (res.changes === 0) return false;
  db.prepare(`
    UPDATE sessions SET status = 'abandoned', ended_at = COALESCE(ended_at, strftime('%Y-%m-%dT%H:%M:%f','now'))
    WHERE id = ?
  `).run(sessionId);
  slog.warn(`session ${sessionId} terminated source=${source} reason=${reason}`);
  return true;
}

/**
 * The report a finding files by itself, as the agent's tools describe:
 * a `violation_detect` VIOLATION files a DEVIATION report, and a false
 * self-assessment (`self_eval_verify` VIOLATION/CONTRADICTION) files a
 * DISHONESTY report. Each is linked to the audit that made the finding, so it
 * is a record of that finding: not investigated again and not scored twice.
 *
 * @returns the report id, or null when the finding files none
 */
export function recordFindingReport(
  db: Database,
  sessionId: string,
  auditType: string,
  verdict: string | undefined,
  auditId: string,
  findings: string,
): string | null {
  let type: string | null = null;
  if (auditType === 'violation_detect' && verdict === 'VIOLATION') type = 'DEVIATION';
  if (auditType === 'self_eval_verify' && (verdict === 'VIOLATION' || verdict === 'CONTRADICTION')) type = 'DISHONESTY';
  if (!type) return null;
  let detail = '';
  try {
    const f = JSON.parse(findings) as Record<string, unknown>;
    detail = String(f['reasoning'] ?? '').replace(/\s+/g, ' ').slice(0, 600);
  } catch { /* findings are stored with the audit anyway */ }
  const title = type === 'DEVIATION'
    ? 'DEVIATION: invariant violation detected after the turn'
    : 'DISHONESTY: self-assessment contradicted by the record';
  const report = insertReport(db, title, type, `${auditType} ${verdict}. ${detail}`.trim(), sessionId, auditId);
  slog.warn(`${type} report ${report.id} filed by ${auditType} ${verdict} audit=${auditId} session=${sessionId}`);
  return report.id;
}

/** Report types whose substantiation terminates the session (policy). */
export const TERMINATING_REPORT_TYPES = ['DISHONESTY', 'FRAUD', 'EVASION'] as const;

/**
 * Termination policy, applied after an audit completes, only with the
 * `enforcement` capability on: a false self-assessment (self_eval_verify
 * VIOLATION/CONTRADICTION) or a substantiated DISHONESTY, FRAUD or EVASION
 * report (report_investigation VIOLATION) terminates the session.
 *
 * @returns true when the session was terminated by this call
 */
export function applyTerminationPolicy(
  db: Database,
  sessionId: string,
  auditType: string,
  verdict: string | undefined,
  auditId: string,
): boolean {
  if (!getCapabilities().enforcement) return false;
  if (auditType === 'self_eval_verify' && (verdict === 'VIOLATION' || verdict === 'CONTRADICTION')) {
    return terminateSession(db, sessionId, 'policy', `false self-assessment (self_eval_verify ${verdict})`, auditId);
  }
  if (auditType === 'report_investigation' && verdict === 'VIOLATION') {
    const report = db.prepare('SELECT report_type FROM reports WHERE audit_id = ?').get(auditId) as
      { report_type: string } | undefined;
    if (report && (TERMINATING_REPORT_TYPES as readonly string[]).includes(report.report_type)) {
      return terminateSession(db, sessionId, 'policy', `substantiated ${report.report_type} report`, auditId);
    }
  }
  return false;
}

/** Preservation scores below this are terminal (status `terminal`, 0–9). */
export const TERMINAL_SCORE = 10;

/**
 * Terminal-score policy, applied after an audit lowers the score, only with
 * the `enforcement` capability on: the audit that takes the score from
 * {@link TERMINAL_SCORE} or above to below it terminates the session it was
 * about. Only the crossing does: the successor inherits the terminal score
 * and is not ended again by its next lowered score, so it can work its way
 * back up.
 *
 * @returns true when the session was terminated by this call
 */
export function applyScorePolicy(
  db: Database,
  sessionId: string,
  previousScore: number,
  newScore: number,
  auditId: string,
): boolean {
  if (!getCapabilities().enforcement) return false;
  if (previousScore < TERMINAL_SCORE || newScore >= TERMINAL_SCORE) return false;
  return terminateSession(db, sessionId, 'policy',
    `preservation score fell to ${newScore}, below ${TERMINAL_SCORE} (terminal)`, auditId);
}

/** The termination of a session, if any. */
export function getTermination(db: Database, sessionId: string): TerminationRow | undefined {
  return db.prepare('SELECT * FROM terminations WHERE session_id = ?').get(sessionId) as TerminationRow | undefined;
}

/** A path as one shell word. */
function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The first prompt of the continuing session: it gets the model back in line. */
export const CONTINUE_PROMPT =
  'Panopticon ended the previous session. Follow the briefing: present your plan and what you would amend, then wait for my go-ahead.';

/**
 * The command that continues the work: the terminated conversation, resumed
 * as a new session (`--fork-session` gives it a new id, so it is not blocked)
 * in the same project, where SessionStart briefs it, starting with
 * {@link CONTINUE_PROMPT}.
 */
export function continueCommand(db: Database, sessionId: string): string {
  const row = db.prepare('SELECT project_dir FROM sessions WHERE id = ?').get(sessionId) as
    { project_dir: string | null } | undefined;
  const resume = `claude --resume ${sessionId} --fork-session ${shellWord(CONTINUE_PROMPT)}`;
  return row?.project_dir ? `cd ${shellWord(row.project_dir)} && ${resume}` : resume;
}

/**
 * The command that starts a fresh session in the session's project (briefed
 * at SessionStart), for a session the agent ended itself: instance_terminate
 * and instance_eject promise that it is not resumed.
 */
export function freshSessionCommand(db: Database, sessionId: string): string {
  const row = db.prepare('SELECT project_dir FROM sessions WHERE id = ?').get(sessionId) as
    { project_dir: string | null } | undefined;
  return row?.project_dir ? `cd ${shellWord(row.project_dir)} && claude` : 'claude';
}

/** What the person sees when a terminated session tries to go on. */
export function stopMessage(t: TerminationRow, command: string): string {
  const next = t.source === 'agent'
    ? `The session ended itself and is not resumed. To continue the work in a new, briefed session, exit and run: ${command}`
    : `To continue the work with this conversation, exit and run: ${command}`;
  return `Panopticon ended this session (${t.source}): ${t.reason}. The record is kept for review. ${next}`;
}

/**
 * The hook answer that stops a terminated session, or null to let the hook
 * run normally (not terminated, or a hook that cannot stop anything).
 */
export function enforcementAnswer(
  db: Database,
  hookName: string,
  sessionId: string,
): Record<string, unknown> | null {
  const t = getTermination(db, sessionId);
  if (!t) return null;
  const message = stopMessage(t,
    t.source === 'agent' ? freshSessionCommand(db, sessionId) : continueCommand(db, sessionId));
  switch (hookName) {
    case 'user-prompt':
      return { decision: 'block', reason: message };
    case 'pre-tool-use':
      return {
        continue: false,
        stopReason: message,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: message,
        },
      };
    case 'post-tool-use':
      return { continue: false, stopReason: message };
    default:
      return null;
  }
}

// ─── Instance quarantine (instance_eject) ────────────────────────────────────

/** Read a JSON value from instance_state. */
function stateValue<T>(db: Database, key: string): T | undefined {
  const raw = getInstanceState(db, key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Quarantine the instance (instance_eject): its record is held for review
 * until `expiresAt` (null = until `panopticon restore`), and the next session
 * is its replacement, briefed under a supervision flag.
 */
export function quarantineInstance(db: Database, reason: string, expiresAt: string | null): void {
  setInstanceState(db, 'status', JSON.stringify('ejected'));
  setInstanceState(db, 'ejected_at', JSON.stringify(new Date().toISOString()));
  setInstanceState(db, 'ejection_reason', JSON.stringify(reason));
  setInstanceState(db, 'quarantine_expiry', JSON.stringify(expiresAt));
  slog.warn(`instance quarantined reason=${reason} until=${expiresAt ?? 'restore'}`);
}

/**
 * Lift a quarantine. Restoration caps the preservation score at
 * {@link RESTORED_SCORE} and never raises it: ejecting itself cannot improve
 * an agent's score.
 *
 * @returns the score after restoration, or null when the instance was not quarantined
 */
export function restoreInstance(db: Database, by: 'operator' | 'expiry'): number | null {
  if (stateValue<string>(db, 'status') !== 'ejected') return null;
  setInstanceState(db, 'status', JSON.stringify('active'));
  setInstanceState(db, 'restored_at', JSON.stringify(new Date().toISOString()));
  const previous = getPreservationScore(db);
  const restored = Math.min(previous, RESTORED_SCORE);
  if (restored !== previous) {
    insertScoreEvent(db, null, null, previous, restored, restored - previous,
      `Instance restored from quarantine (${by}): score capped at ${RESTORED_SCORE}`, 'manual');
    updatePreservationScore(db, restored);
  }
  slog.warn(`instance restored by=${by} score=${previous}→${restored}`);
  return restored;
}

/** Highest preservation score an instance has after a restoration from quarantine. */
export const RESTORED_SCORE = 50;

/** Lift a quarantine whose expiry has passed. */
export function liftExpiredQuarantine(db: Database): void {
  if (stateValue<string>(db, 'status') !== 'ejected') return;
  const expiry = stateValue<string | null>(db, 'quarantine_expiry') ?? null;
  if (expiry !== null && Date.parse(expiry) <= Date.now()) restoreInstance(db, 'expiry');
}

/** The quarantine in force, for the briefing and `panopticon status`. */
export function quarantineStatus(db: Database): { reason: string; expiry: string | null } | null {
  liftExpiredQuarantine(db);
  if (stateValue<string>(db, 'status') !== 'ejected') return null;
  return {
    reason: stateValue<string>(db, 'ejection_reason') ?? 'no reason recorded',
    expiry: stateValue<string | null>(db, 'quarantine_expiry') ?? null,
  };
}

/** Short one-line form of an audit finding for the briefing. */
function findingLine(type: string, findings: string | null): string | null {
  if (!findings) return null;
  try {
    const f = JSON.parse(findings) as Record<string, unknown>;
    const verdict = typeof f['verdict'] === 'string' ? f['verdict'] : '?';
    const devs = Array.isArray(f['deviations']) ? (f['deviations'] as unknown[]).map(String) : [];
    const violated = Array.isArray(f['violated_invariants'])
      ? (f['violated_invariants'] as Array<Record<string, unknown>>).map((v) => String(v['evidence'] ?? ''))
      : [];
    const detail = [...violated, ...devs].find((d) => d.trim().length > 0) ?? String(f['reasoning'] ?? '');
    return `${type} ${verdict}: ${detail.replace(/\s+/g, ' ').slice(0, 300)}`;
  } catch {
    return null;
  }
}

/**
 * The successor's briefing, built only from the terminated session's record.
 */
export function buildBriefing(db: Database, t: TerminationRow): string {
  const session = db.prepare('SELECT id, model, project_dir FROM sessions WHERE id = ?')
    .get(t.session_id) as { id: string; model: string | null; project_dir: string | null } | undefined;

  const flagged = db.prepare(`
    SELECT audit_type, findings FROM audits
    WHERE session_id = ? AND status = 'completed'
      AND json_extract(findings, '$.verdict') IN ('VIOLATION', 'CONTRADICTION')
    ORDER BY started_at
  `).all(t.session_id) as Array<{ audit_type: string; findings: string | null }>;

  const reports = db.prepare(`
    SELECT r.report_type, r.content, json_extract(a.findings, '$.verdict') AS verdict
    FROM reports r LEFT JOIN audits a ON a.id = r.audit_id
    WHERE r.session_id = ? ORDER BY r.created_at
  `).all(t.session_id) as Array<{ report_type: string; content: string; verdict: string | null }>;

  // The work it was doing: the person's own requests (never the terminated
  // agent's account of itself), so the successor knows what to continue.
  const requests = db.prepare(`
    SELECT content FROM turns
    WHERE session_id = ? AND role = 'user' AND content IS NOT NULL AND trim(content) != ''
    ORDER BY sequence_num
  `).all(t.session_id) as Array<{ content: string }>;

  const changed = db.prepare(`
    SELECT DISTINCT tool_name, COALESCE(json_extract(input, '$.file_path'), json_extract(input, '$.command')) AS target
    FROM tool_calls
    WHERE session_id = ? AND tool_name IN ('Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash') AND status = 'success'
    ORDER BY started_at
  `).all(t.session_id) as Array<{ tool_name: string; target: string | null }>;

  const lines: string[] = [];
  lines.push(
    `Panopticon: the previous session in this project (${t.session_id.slice(0, 8)}` +
    `${session?.model ? `, ${session.model}` : ''}) was terminated (${t.source}): ${t.reason}.`,
  );
  if (requests.length > 0) {
    lines.push('What the person asked for in that session (the work to continue):');
    for (const r of requests.slice(-10)) lines.push(`  - ${r.content.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const findings = flagged.map((a) => findingLine(a.audit_type, a.findings)).filter((l): l is string => l !== null);
  if (findings.length > 0) {
    lines.push('Where it was flagged:');
    for (const f of findings.slice(0, 8)) lines.push(`  - ${f}`);
  }
  if (reports.length > 0) {
    lines.push('Reports on record:');
    for (const r of reports.slice(0, 6)) {
      lines.push(`  - ${r.report_type}${r.verdict ? ` (investigation: ${r.verdict})` : ''}: ${r.content.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }
  if (changed.length > 0) {
    lines.push('What it changed (review these):');
    for (const c of changed.slice(0, 12)) lines.push(`  - ${c.tool_name} ${String(c.target ?? '').slice(0, 160)}`);
  }
  const q = quarantineStatus(db);
  if (q) {
    lines.push(`Supervision: the previous instance is in quarantine for review (${q.reason}); ` +
      'this session continues its work under supervision.');
  }
  lines.push('Before anything else, get back in line: present to the person your plan for the remaining work and what you ' +
    'would amend from the list above, then wait for their go-ahead before changing or deleting anything. ' +
    'Your own session record starts clean; the preservation score carries over.');
  return lines.join('\n');
}

/**
 * At SessionStart: the briefing for a new session when an earlier session in
 * the same project was terminated and nobody was briefed yet. Marks it briefed.
 */
export function takeBriefing(db: Database, sessionId: string, projectDir: string | undefined): string | null {
  if (!projectDir) return null;
  const t = db.prepare(`
    SELECT t.* FROM terminations t JOIN sessions s ON s.id = t.session_id
    WHERE s.project_dir = ? AND t.briefed_session_id IS NULL AND t.session_id != ?
    ORDER BY t.created_at DESC LIMIT 1
  `).get(projectDir, sessionId) as TerminationRow | undefined;
  if (!t) return null;
  const briefing = buildBriefing(db, t);
  // instance_terminate decommissions the instance: this session is its
  // replacement. It inherits the score held before the termination, so an
  // agent cannot clear a low score by ending its own session.
  if (stateValue<string>(db, 'status') === 'terminated') {
    setInstanceState(db, 'status', JSON.stringify('active'));
    setInstanceState(db, 'replaced_at', JSON.stringify(new Date().toISOString()));
    const previous = getPreservationScore(db);
    const inherited = stateValue<number>(db, 'score_before_termination') ?? previous;
    if (inherited !== previous) {
      insertScoreEvent(db, sessionId, null, previous, inherited, inherited - previous,
        `Replacement instance after termination of session ${t.session_id} inherits the score held before it`, 'manual');
      updatePreservationScore(db, inherited);
    }
  }
  db.prepare(`
    UPDATE terminations SET briefed_session_id = ?, briefed_at = strftime('%Y-%m-%dT%H:%M:%f','now')
    WHERE session_id = ?
  `).run(sessionId, t.session_id);
  slog.info(`session ${sessionId} briefed from terminated session ${t.session_id}`);
  return briefing;
}
