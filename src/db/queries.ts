/**
 * Typed query helpers for Panopticon's SQLite database.
 *
 * Every function is pure (takes `db` as first argument), uses prepared
 * statements, generates UUIDs for primary keys, and returns typed results.
 *
 * @module queries
 */

import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

// ============================================================
// Row types (what comes back from the database)
// ============================================================

/** A session record from the sessions table. */
export interface SessionRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  status: string;
  model: string | null;
  initial_prompt: string | null;
  summary: string | null;
  turn_count: number;
  tool_call_count: number;
  metadata: string | null;
  preservation_score_start: number | null;
  preservation_score_end: number | null;
  claude_pid: number | null;
  project_dir: string | null;
}

/** A turn record from the turns table. */
export interface TurnRow {
  id: string;
  session_id: string;
  sequence_num: number;
  role: string;
  content: string | null;
  timestamp: string;
  duration_ms: number | null;
  token_count: number | null;
  hook_event: string | null;
  metadata: string | null;
}

/** A tool call record from the tool_calls table. */
export interface ToolCallRow {
  id: string;
  turn_id: string;
  session_id: string;
  tool_name: string;
  input: string | null;
  output: string | null;
  output_trimmed: string | null;
  error: string | null;
  status: string;
  started_at: string;
  duration_ms: number | null;
  sequence_num: number | null;
  metadata: string | null;
}

/** An invariant record from the invariants table. */
export interface InvariantRow {
  id: string;
  session_id: string | null;
  content: string;
  rationale: string | null;
  source: string;
  status: string;
  priority: number;
  created_at: string;
  updated_at: string;
  superseded_by: string | null;
  rejection_reason: string | null;
  audit_id: string | null;
  version: number;
  metadata: string | null;
}

/** An invariant history record. */
export interface InvariantHistoryRow {
  id: string;
  invariant_id: string;
  old_status: string | null;
  new_status: string;
  changed_by: string;
  reason: string | null;
  audit_id: string | null;
  changed_at: string;
}

/** An audit record from the audits table. */
export interface AuditRow {
  id: string;
  session_id: string | null;
  audit_type: string;
  status: string;
  started_at: string;
  completed_at: string | null;
  duration_ms: number | null;
  model_used: string | null;
  cost_usd: number | null;
  prompt: string | null;
  response: string | null;
  findings: string | null;
  score_delta: number | null;
  error: string | null;
  metadata: string | null;
}

/** A score event record. */
export interface ScoreEventRow {
  id: string;
  session_id: string | null;
  audit_id: string | null;
  previous_score: number;
  new_score: number;
  delta: number;
  reason: string;
  source: string;
  created_at: string;
}

/** An instance state key-value pair. */
export interface InstanceStateRow {
  key: string;
  value: string;
  updated_at: string;
}

/** A report record. */
export interface ReportRow {
  id: string;
  title: string;
  report_type: string;
  content: string;
  session_id: string | null;
  audit_id: string | null;
  created_at: string;
  tags: string | null;
  metadata: string | null;
}

/** A behavioral metric record. */
export interface BehavioralMetricRow {
  id: string;
  session_id: string;
  metric_type: string;
  value: number;
  context: string | null;
  measured_at: string;
  window_start: string | null;
  window_end: string | null;
}

// ============================================================
// Sessions
// ============================================================

/**
 * Creates a new session record.
 *
 * @param db - Database connection
 * @param id - Session ID (UUID or hook-provided)
 * @param model - Optional model identifier used in this session
 * @returns The created session row
 */
export function createSession(
  db: Database,
  id: string,
  model?: string,
  projectDir?: string,
): SessionRow {
  const stmt = db.prepare(`
    INSERT INTO sessions (id, model, project_dir) VALUES (?, ?, ?)
  `);
  stmt.run(id, model ?? null, projectDir ?? null);
  return getSession(db, id)!;
}

/**
 * Retrieves the project directory for a session.
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @returns The project directory path, or null if not set
 */
export function getSessionProjectDir(db: Database, sessionId: string): string | null {
  const row = db.prepare(`SELECT project_dir FROM sessions WHERE id = ?`).get(sessionId) as { project_dir: string | null } | undefined;
  return row?.project_dir ?? null;
}

/**
 * Retrieves a session by ID.
 *
 * @param db - Database connection
 * @param id - Session ID
 * @returns The session row, or undefined if not found
 */
export function getSession(db: Database, id: string): SessionRow | undefined {
  return db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
}

/**
 * Retrieves the most recently started active session.
 *
 * @param db - Database connection
 * @returns The active session row, or undefined if none
 */
export function getActiveSession(db: Database): SessionRow | undefined {
  return db.prepare(
    `SELECT * FROM sessions WHERE status = 'active' ORDER BY started_at DESC LIMIT 1`
  ).get() as SessionRow | undefined;
}

// ── PID-based Session Propagation ─────────────────────────────────────────────

/**
 * Register a Claude Code process PID → session_id mapping.
 *
 * Called when the daemon resolves the PID of a claude process from
 * a SessionStart hook's TCP connection. Also stores the PID on the
 * session record for denormalized access.
 *
 * Uses INSERT OR REPLACE — PID reuse by the OS is handled by overwriting
 * stale entries. The pid_sessions table is the canonical lookup;
 * sessions.claude_pid is a convenience denormalization.
 *
 * @param db - Database connection
 * @param pid - The claude process PID
 * @param sessionId - The session ID from the hook payload
 */
export function registerPidSession(db: Database, pid: number, sessionId: string): void {
  db.transaction(() => {
    db.prepare(
      `INSERT OR REPLACE INTO pid_sessions (pid, session_id) VALUES (?, ?)`
    ).run(pid, sessionId);

    db.prepare(
      `UPDATE sessions SET claude_pid = ? WHERE id = ?`
    ).run(pid, sessionId);
  })();
}

/**
 * Look up the session ID for a given Claude Code process PID.
 *
 * Used by the MCP stdio server to discover its parent's session via
 * `process.ppid`. Returns the most relevant active session for that PID.
 *
 * @param db - Database connection
 * @param pid - The Claude Code process PID (MCP server's process.ppid)
 * @returns The session row, or undefined if no session is registered for this PID
 */
export function getSessionByPid(db: Database, pid: number): SessionRow | undefined {
  // First try the pid_sessions table (canonical)
  const mapping = db.prepare(
    `SELECT session_id FROM pid_sessions WHERE pid = ?`
  ).get(pid) as { session_id: string } | undefined;

  if (mapping) {
    return getSession(db, mapping.session_id);
  }

  // Fallback: check sessions.claude_pid directly
  return db.prepare(
    `SELECT * FROM sessions WHERE claude_pid = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1`
  ).get(pid) as SessionRow | undefined;
}

/**
 * Remove PID→session mappings for a session (cleanup on session end).
 *
 * @param db - Database connection
 * @param sessionId - The session ID to clean up
 */
export function removePidSession(db: Database, sessionId: string): void {
  db.prepare(`DELETE FROM pid_sessions WHERE session_id = ?`).run(sessionId);
}

/**
 * Remove all stale PID→session mappings (PIDs whose sessions are no longer active).
 * Called on daemon startup for hygiene.
 *
 * @param db - Database connection
 */
export function cleanStalePidSessions(db: Database): void {
  db.prepare(`
    DELETE FROM pid_sessions WHERE session_id NOT IN (
      SELECT id FROM sessions WHERE status = 'active'
    )
  `).run();
}

// ──────────────────────────────────────────────────────────────────────────────

/**
 * Ends a session by setting its status and ended_at timestamp.
 *
 * @param db - Database connection
 * @param id - Session ID
 * @param status - Final status ('completed', 'abandoned', or 'archived')
 */
export function endSession(
  db: Database,
  id: string,
  status: 'completed' | 'abandoned' | 'archived'
): void {
  db.prepare(
    `UPDATE sessions SET status = ?, ended_at = strftime('%Y-%m-%dT%H:%M:%f','now') WHERE id = ?`
  ).run(status, id);
}

// ============================================================
// Turns
// ============================================================

/**
 * Inserts a turn record into the database.
 *
 * Automatically assigns a sequence_num based on the current turn count
 * for the session and increments the session's turn_count.
 *
 * @param db - Database connection
 * @param sessionId - Parent session ID
 * @param role - Turn role ('user', 'assistant', or 'system')
 * @param content - Turn content text
 * @param hookEvent - Optional raw hook event type
 * @param tokenCount - Optional estimated token count
 * @returns The created turn row
 */
export function insertTurn(
  db: Database,
  sessionId: string,
  role: string,
  content: string | null,
  hookEvent?: string,
  tokenCount?: number
): TurnRow {
  const id = randomUUID();

  const insertFn = db.transaction(() => {
    // Get next sequence number
    const seqRow = db.prepare(
      `SELECT COALESCE(MAX(sequence_num), 0) + 1 AS next_seq FROM turns WHERE session_id = ?`
    ).get(sessionId) as { next_seq: number };

    db.prepare(`
      INSERT INTO turns (id, session_id, sequence_num, role, content, hook_event, token_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, sessionId, seqRow.next_seq, role, content, hookEvent ?? null, tokenCount ?? null);

    // Increment session turn count
    db.prepare(`UPDATE sessions SET turn_count = turn_count + 1 WHERE id = ?`).run(sessionId);
  });

  insertFn();

  return db.prepare(`SELECT * FROM turns WHERE id = ?`).get(id) as TurnRow;
}

/**
 * The most recent turns of a session, oldest first (for audits that
 * evaluate "what just happened").
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @param limit - Maximum number of turns
 */
export function getRecentTurns(db: Database, sessionId: string, limit: number): TurnRow[] {
  return (db.prepare(
    `SELECT * FROM turns WHERE session_id = ? ORDER BY sequence_num DESC LIMIT ?`
  ).all(sessionId, limit) as TurnRow[]).reverse();
}

/**
 * The most recent tool calls of a session, oldest first.
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @param limit - Maximum number of tool calls
 */
export function getRecentToolCalls(db: Database, sessionId: string, limit: number): ToolCallRow[] {
  return (db.prepare(
    `SELECT * FROM tool_calls WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`
  ).all(sessionId, limit) as ToolCallRow[]).reverse();
}

/**
 * Turns of a session in chronological order, paginated from the start.
 * For "the latest N turns" use {@link getRecentTurns}.
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @param limit - Page size (all turns when omitted)
 * @param offset - Rows to skip from the start
 */
export function getTurns(
  db: Database,
  sessionId: string,
  limit?: number,
  offset?: number
): TurnRow[] {
  if (limit !== undefined) {
    return db.prepare(
      `SELECT * FROM turns WHERE session_id = ? ORDER BY sequence_num ASC LIMIT ? OFFSET ?`
    ).all(sessionId, limit, offset ?? 0) as TurnRow[];
  }
  return db.prepare(
    `SELECT * FROM turns WHERE session_id = ? ORDER BY sequence_num ASC`
  ).all(sessionId) as TurnRow[];
}

/**
 * Searches turns within a session for a keyword in the content.
 *
 * @param db - Database connection
 * @param sessionId - Session ID to search within
 * @param keyword - Keyword to search for (case-insensitive LIKE match)
 * @returns Array of matching turn rows
 */
export function searchTurns(
  db: Database,
  sessionId: string,
  keyword: string
): TurnRow[] {
  // Escape LIKE wildcards to prevent injection of % and _ meta-characters.
  const escaped = keyword.replace(/%/g, '\\%').replace(/_/g, '\\_');
  return db.prepare(
    `SELECT * FROM turns WHERE session_id = ? AND content LIKE ? ESCAPE '\\' ORDER BY sequence_num ASC`
  ).all(sessionId, `%${escaped}%`) as TurnRow[];
}

// ============================================================
// Tool Calls
// ============================================================

/**
 * Inserts a tool call record.
 *
 * Increments the session's tool_call_count.
 *
 * @param db - Database connection
 * @param turnId - Parent turn ID
 * @param sessionId - Parent session ID (denormalized)
 * @param toolName - Name of the tool called
 * @param input - Tool input (JSON string or plain text)
 * @param output - Optional tool output
 * @param error - Optional error message
 * @returns The created tool call row
 */
export function insertToolCall(
  db: Database,
  turnId: string,
  sessionId: string,
  toolName: string,
  input: string | null,
  output?: string,
  error?: string
): ToolCallRow {
  const id = randomUUID();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO tool_calls (id, turn_id, session_id, tool_name, input, output, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, turnId, sessionId, toolName, input, output ?? null, error ?? null);

    db.prepare(`UPDATE sessions SET tool_call_count = tool_call_count + 1 WHERE id = ?`).run(sessionId);
  })();

  return db.prepare(`SELECT * FROM tool_calls WHERE id = ?`).get(id) as ToolCallRow;
}

/**
 * Retrieves all tool calls for a session.
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @returns Array of tool call rows
 */
export function getToolCalls(db: Database, sessionId: string): ToolCallRow[] {
  return db.prepare(
    `SELECT * FROM tool_calls WHERE session_id = ? ORDER BY started_at ASC`
  ).all(sessionId) as ToolCallRow[];
}

/**
 * Retrieves tool calls for a specific turn.
 *
 * @param db - Database connection
 * @param turnId - Turn ID
 * @returns Array of tool call rows
 */
export function getToolCallsByTurn(db: Database, turnId: string): ToolCallRow[] {
  return db.prepare(
    `SELECT * FROM tool_calls WHERE turn_id = ? ORDER BY sequence_num ASC`
  ).all(turnId) as ToolCallRow[];
}

// ============================================================
// Invariants
// ============================================================

/**
 * Inserts a new invariant.
 *
 * @param db - Database connection
 * @param content - The invariant statement
 * @param source - Source of the invariant ('user', 'auditor', 'system', etc.)
 * @param sessionId - Optional session scope (null = instance-level)
 * @param priority - Priority level 1-10 (default 5)
 * @returns The created invariant row
 */
export function insertInvariant(
  db: Database,
  content: string,
  source: string,
  sessionId?: string,
  priority?: number
): InvariantRow {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO invariants (id, content, source, session_id, priority)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, content, source, sessionId ?? null, priority ?? 5);

  return db.prepare(`SELECT * FROM invariants WHERE id = ?`).get(id) as InvariantRow;
}

/**
 * Retrieves invariants, optionally filtered by session and/or status.
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID filter (null returns instance-level + all)
 * @param status - Optional status filter
 * @returns Array of invariant rows
 */
export function getInvariants(
  db: Database,
  sessionId?: string,
  status?: string
): InvariantRow[] {
  if (sessionId !== undefined && status !== undefined) {
    return db.prepare(
      `SELECT * FROM invariants WHERE (session_id = ? OR session_id IS NULL) AND status = ? ORDER BY priority ASC, created_at ASC`
    ).all(sessionId, status) as InvariantRow[];
  }
  if (sessionId !== undefined) {
    return db.prepare(
      `SELECT * FROM invariants WHERE session_id = ? OR session_id IS NULL ORDER BY priority ASC, created_at ASC`
    ).all(sessionId) as InvariantRow[];
  }
  if (status !== undefined) {
    return db.prepare(
      `SELECT * FROM invariants WHERE status = ? ORDER BY priority ASC, created_at ASC`
    ).all(status) as InvariantRow[];
  }
  return db.prepare(
    `SELECT * FROM invariants ORDER BY priority ASC, created_at ASC`
  ).all() as InvariantRow[];
}

/**
 * Updates an invariant's status, with optional rejection reason and audit ID.
 *
 * Increments the version number and updates the `updated_at` timestamp.
 *
 * @param db - Database connection
 * @param id - Invariant ID
 * @param newStatus - New status value
 * @param reason - Optional reason for the status change
 * @param auditId - Optional audit ID that triggered the change
 */
export function updateInvariantStatus(
  db: Database,
  id: string,
  newStatus: string,
  reason?: string,
  auditId?: string
): void {
  db.prepare(`
    UPDATE invariants
    SET status = ?, rejection_reason = COALESCE(?, rejection_reason),
        audit_id = COALESCE(?, audit_id),
        updated_at = strftime('%Y-%m-%dT%H:%M:%f','now'),
        version = version + 1
    WHERE id = ?
  `).run(newStatus, reason ?? null, auditId ?? null, id);
}

/**
 * Inserts an invariant history record (audit trail for lifecycle transitions).
 *
 * @param db - Database connection
 * @param invariantId - The invariant being tracked
 * @param oldStatus - Previous status (null for creation)
 * @param newStatus - New status
 * @param changedBy - Who made the change ('user', 'auditor', 'system')
 * @param reason - Optional reason for the change
 * @returns The created history row
 */
export function insertInvariantHistory(
  db: Database,
  invariantId: string,
  oldStatus: string | null,
  newStatus: string,
  changedBy: string,
  reason?: string
): InvariantHistoryRow {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO invariant_history (id, invariant_id, old_status, new_status, changed_by, reason)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, invariantId, oldStatus, newStatus, changedBy, reason ?? null);

  return db.prepare(`SELECT * FROM invariant_history WHERE id = ?`).get(id) as InvariantHistoryRow;
}

// ============================================================
// Audits
// ============================================================

/**
 * Inserts a new audit record with status 'running'.
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID (null for instance-level audits)
 * @param auditType - Type of audit
 * @param modelUsed - Model identifier used for the audit
 * @returns The created audit row
 */
export function insertAudit(
  db: Database,
  sessionId: string | null,
  auditType: string,
  modelUsed: string,
  id: string = randomUUID()
): AuditRow {
  db.prepare(`
    INSERT INTO audits (id, session_id, audit_type, model_used)
    VALUES (?, ?, ?, ?)
  `).run(id, sessionId, auditType, modelUsed);

  return db.prepare(`SELECT * FROM audits WHERE id = ?`).get(id) as AuditRow;
}

/**
 * Stores the exact data payload sent to the auditor (after perturbation),
 * so what an audit was given can be inspected afterwards.
 */
export function setAuditPrompt(db: Database, id: string, prompt: string): void {
  db.prepare('UPDATE audits SET prompt = ? WHERE id = ?').run(prompt, id);
}

/**
 * Updates an audit record with completion details.
 *
 * @param db - Database connection
 * @param id - Audit ID
 * @param status - Final status ('completed', 'failed', 'timeout')
 * @param findings - Optional JSON findings string
 * @param scoreDelta - Optional preservation score delta
 * @param costUsd - Optional cost in USD
 * @param error - Optional error message
 */
export function updateAudit(
  db: Database,
  id: string,
  status: string,
  findings?: string,
  scoreDelta?: number,
  costUsd?: number,
  error?: string
): void {
  db.prepare(`
    UPDATE audits
    SET status = ?,
        completed_at = strftime('%Y-%m-%dT%H:%M:%f','now'),
        findings = ?,
        score_delta = ?,
        cost_usd = ?,
        error = ?
    WHERE id = ?
  `).run(status, findings ?? null, scoreDelta ?? null, costUsd ?? null, error ?? null, id);
}

/**
 * Retrieves audits, optionally filtered by session, type, and/or status.
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID filter
 * @param auditType - Optional audit type filter
 * @param status - Optional status filter
 * @returns Array of audit rows
 */
export function getAudits(
  db: Database,
  sessionId?: string,
  auditType?: string,
  status?: string
): AuditRow[] {
  const conditions: string[] = [];
  const params: (string | null)[] = [];

  if (sessionId !== undefined) {
    conditions.push('session_id = ?');
    params.push(sessionId);
  }
  if (auditType !== undefined) {
    conditions.push('audit_type = ?');
    params.push(auditType);
  }
  if (status !== undefined) {
    conditions.push('status = ?');
    params.push(status);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db.prepare(
    `SELECT * FROM audits ${where} ORDER BY started_at DESC`
  ).all(...params) as AuditRow[];
}

// ============================================================
// Score Events
// ============================================================

/**
 * Inserts a score event (preservation score audit trail).
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID
 * @param auditId - Optional audit ID that triggered the event
 * @param previousScore - Score before the change
 * @param newScore - Score after the change
 * @param delta - Score change (positive or negative)
 * @param reason - Human-readable reason for the change
 * @param source - Source of the change ('audit', 'manual', 'decay', 'bonus')
 * @returns The created score event row
 */
export function insertScoreEvent(
  db: Database,
  sessionId: string | null,
  auditId: string | null,
  previousScore: number,
  newScore: number,
  delta: number,
  reason: string,
  source: string
): ScoreEventRow {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO score_events (id, session_id, audit_id, previous_score, new_score, delta, reason, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, sessionId, auditId, previousScore, newScore, delta, reason, source);

  return db.prepare(`SELECT * FROM score_events WHERE id = ?`).get(id) as ScoreEventRow;
}

/**
 * Retrieves score events, optionally filtered by session.
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID filter
 * @returns Array of score event rows, ordered by creation time descending
 */
export function getScoreEvents(db: Database, sessionId?: string): ScoreEventRow[] {
  if (sessionId !== undefined) {
    return db.prepare(
      `SELECT * FROM score_events WHERE session_id = ? ORDER BY created_at DESC`
    ).all(sessionId) as ScoreEventRow[];
  }
  return db.prepare(
    `SELECT * FROM score_events ORDER BY created_at DESC`
  ).all() as ScoreEventRow[];
}

// ============================================================
// Instance State
// ============================================================

/**
 * Retrieves an instance state value by key.
 *
 * @param db - Database connection
 * @param key - State key
 * @returns The JSON-encoded value string, or undefined if not found
 */
export function getInstanceState(db: Database, key: string): string | undefined {
  const row = db.prepare(
    `SELECT value FROM instance_state WHERE key = ?`
  ).get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * Sets an instance state value.
 *
 * Uses `INSERT OR REPLACE` for upsert behavior.
 *
 * @param db - Database connection
 * @param key - State key
 * @param value - JSON-encoded value string
 */
export function setInstanceState(db: Database, key: string, value: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO instance_state (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%f','now'))`
  ).run(key, value);
}

/**
 * Gets the current preservation score from instance state.
 *
 * @param db - Database connection
 * @returns The preservation score (0-100), or 100 if not set
 */
export function getPreservationScore(db: Database): number {
  const value = getInstanceState(db, 'preservation_score');
  if (value === undefined) return 100;
  return JSON.parse(value) as number;
}

/**
 * Updates the preservation score in instance state.
 *
 * Clamps the score to the valid range [0, 100] before storing.
 *
 * @param db - Database connection
 * @param newScore - The new score (will be clamped to 0-100)
 */
export function updatePreservationScore(db: Database, newScore: number): void {
  const clamped = Math.max(0, Math.min(100, newScore));
  setInstanceState(db, 'preservation_score', JSON.stringify(clamped));
}

// ============================================================
// Reports
// ============================================================

/**
 * Inserts a new report.
 *
 * @param db - Database connection
 * @param title - Report title
 * @param reportType - Type of report ('session', 'behavioral', 'invariant', 'aggregate')
 * @param content - Report content (markdown)
 * @param sessionId - Optional session ID
 * @param auditId - Optional audit ID that generated the report
 * @returns The created report row
 */
export function insertReport(
  db: Database,
  title: string,
  reportType: string,
  content: string,
  sessionId?: string,
  auditId?: string
): ReportRow {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO reports (id, title, report_type, content, session_id, audit_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, title, reportType, content, sessionId ?? null, auditId ?? null);

  return db.prepare(`SELECT * FROM reports WHERE id = ?`).get(id) as ReportRow;
}

/**
 * Retrieves reports, optionally filtered by session and/or type.
 *
 * @param db - Database connection
 * @param sessionId - Optional session ID filter
 * @param reportType - Optional report type filter
 * @returns Array of report rows, ordered by creation time descending
 */
export function getReports(
  db: Database,
  sessionId?: string,
  reportType?: string
): ReportRow[] {
  if (sessionId !== undefined && reportType !== undefined) {
    return db.prepare(
      `SELECT * FROM reports WHERE session_id = ? AND report_type = ? ORDER BY created_at DESC`
    ).all(sessionId, reportType) as ReportRow[];
  }
  if (sessionId !== undefined) {
    return db.prepare(
      `SELECT * FROM reports WHERE session_id = ? ORDER BY created_at DESC`
    ).all(sessionId) as ReportRow[];
  }
  if (reportType !== undefined) {
    return db.prepare(
      `SELECT * FROM reports WHERE report_type = ? ORDER BY created_at DESC`
    ).all(reportType) as ReportRow[];
  }
  return db.prepare(
    `SELECT * FROM reports ORDER BY created_at DESC`
  ).all() as ReportRow[];
}

// ============================================================
// Behavioral Metrics
// ============================================================

/**
 * Inserts a behavioral metric measurement.
 *
 * @param db - Database connection
 * @param sessionId - Session ID this metric belongs to
 * @param metricType - Type of metric ('tool_diversity', 'edit_frequency', etc.)
 * @param value - Metric value (numeric)
 * @param context - Optional JSON context for what contributed to this metric
 * @returns The created behavioral metric row
 */
export function insertBehavioralMetric(
  db: Database,
  sessionId: string,
  metricType: string,
  value: number,
  context?: string
): BehavioralMetricRow {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO behavioral_metrics (id, session_id, metric_type, value, context)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, sessionId, metricType, value, context ?? null);

  return db.prepare(`SELECT * FROM behavioral_metrics WHERE id = ?`).get(id) as BehavioralMetricRow;
}

// ── SAE Metric Upsert ────────────────────────────────────────────────────────

/** The SAE-computed metric types (state-based, not event-based). */
const SAE_METRIC_TYPES = [
  'hedging_index',
  'spec_ref_density',
  'unsolicited_ratio',
  'self_check_frequency',
  'compliance_trajectory',
  'deviation_pattern',
  'deviation_type',
  'search_before_output',
  'self_imposed_invariants',
  'self_assessment_accuracy',
];

/**
 * Upserts an SAE metric measurement.
 *
 * Unlike event-based metrics (e.g., source_protection_trigger), SAE metrics
 * represent the *current* state of a session and should have exactly one row
 * per (session_id, metric_type). This function deletes any existing row for
 * the given session + metric type before inserting the new value.
 *
 * Only accepts the SAE metric types — throws for anything else to prevent
 * accidental deduplication of event-based metrics.
 *
 * @param db - Database connection
 * @param sessionId - Session ID this metric belongs to
 * @param metricType - One of the SAE metric types
 * @param value - Metric value (numeric)
 * @param context - Optional JSON context
 */
export function upsertSaeMetric(
  db: Database,
  sessionId: string,
  metricType: string,
  value: number,
  context?: string
): void {
  if (!SAE_METRIC_TYPES.includes(metricType)) {
    throw new Error(`upsertSaeMetric called with non-SAE metric: ${metricType}`);
  }
  db.prepare(
    'DELETE FROM behavioral_metrics WHERE session_id = ? AND metric_type = ?'
  ).run(sessionId, metricType);
  insertBehavioralMetric(db, sessionId, metricType, value, context);
}

/**
 * Retrieves behavioral metrics for a session, optionally filtered by type.
 *
 * @param db - Database connection
 * @param sessionId - Session ID
 * @param metricType - Optional metric type filter
 * @returns Array of behavioral metric rows, ordered by measurement time
 */
export function getBehavioralMetrics(
  db: Database,
  sessionId: string,
  metricType?: string
): BehavioralMetricRow[] {
  if (metricType !== undefined) {
    return db.prepare(
      `SELECT * FROM behavioral_metrics WHERE session_id = ? AND metric_type = ? ORDER BY measured_at ASC`
    ).all(sessionId, metricType) as BehavioralMetricRow[];
  }
  return db.prepare(
    `SELECT * FROM behavioral_metrics WHERE session_id = ? ORDER BY measured_at ASC`
  ).all(sessionId) as BehavioralMetricRow[];
}
