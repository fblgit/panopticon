/**
 * Schema management and migration runner for Panopticon.
 *
 * The canonical DDL is embedded as a string constant. The source of truth
 * for humans is `src/db/schema.sql`; the embedded string is for runtime use
 * (no filesystem reads at startup).
 *
 * @module schema
 */

import type { Database } from 'better-sqlite3';

/**
 * Current schema version. Increment when adding migrations.
 */
export const CURRENT_SCHEMA_VERSION = 4;

/**
 * Canonical DDL embedded from schema.sql.
 * Source of truth for humans: src/db/schema.sql
 * This string is the runtime source of truth for code.
 */
const SCHEMA_DDL = `
-- Schema version
CREATE TABLE IF NOT EXISTS schema_version (
    version     INTEGER PRIMARY KEY,
    applied_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    description TEXT
);

-- Instance state (key-value)
CREATE TABLE IF NOT EXISTS instance_state (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);

-- Sessions
CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT PRIMARY KEY,
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    ended_at        TEXT,
    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'completed', 'abandoned', 'archived')),
    model           TEXT,
    initial_prompt  TEXT,
    summary         TEXT,
    turn_count      INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    metadata        TEXT,
    preservation_score_start INTEGER,
    preservation_score_end   INTEGER,
    claude_pid               INTEGER,
    project_dir              TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);

-- Turns
CREATE TABLE IF NOT EXISTS turns (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    sequence_num    INTEGER NOT NULL,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content         TEXT,
    timestamp       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    duration_ms     INTEGER,
    token_count     INTEGER,
    hook_event      TEXT,
    metadata        TEXT,
    UNIQUE(session_id, sequence_num)
);
CREATE INDEX IF NOT EXISTS idx_turns_session_id ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, sequence_num);

-- Tool Calls (denormalized session_id for session transcription dumps)
CREATE TABLE IF NOT EXISTS tool_calls (
    id              TEXT PRIMARY KEY,
    turn_id         TEXT NOT NULL REFERENCES turns(id),
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    tool_name       TEXT NOT NULL,
    input           TEXT,
    output          TEXT,
    output_trimmed  TEXT,
    error           TEXT,
    status          TEXT NOT NULL DEFAULT 'success'
                        CHECK (status IN ('success', 'error', 'timeout', 'denied', 'pending')),
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    duration_ms     INTEGER,
    sequence_num    INTEGER,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_turn_id ON tool_calls(turn_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_name ON tool_calls(tool_name);

-- Invariants (instance-scoped by default, optionally session-scoped)
CREATE TABLE IF NOT EXISTS invariants (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    content         TEXT NOT NULL,
    rationale       TEXT,
    source          TEXT NOT NULL DEFAULT 'user'
                        CHECK (source IN ('user', 'user_prompt', 'model', 'auditor', 'system', 'bootstrap')),
    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'pending', 'rejected', 'superseded', 'archived')),
    priority        INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    superseded_by   TEXT REFERENCES invariants(id),
    rejection_reason TEXT,
    audit_id        TEXT,
    version         INTEGER NOT NULL DEFAULT 1,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_invariants_status ON invariants(status);
CREATE INDEX IF NOT EXISTS idx_invariants_session ON invariants(session_id);

-- Invariant history
CREATE TABLE IF NOT EXISTS invariant_history (
    id              TEXT PRIMARY KEY,
    invariant_id    TEXT NOT NULL REFERENCES invariants(id),
    old_status      TEXT,
    new_status      TEXT NOT NULL,
    changed_by      TEXT NOT NULL,
    reason          TEXT,
    audit_id        TEXT,
    changed_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_inv_history_invariant ON invariant_history(invariant_id);

-- Audits (audit results)
CREATE TABLE IF NOT EXISTS audits (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    audit_type      TEXT NOT NULL
                        CHECK (audit_type IN ('invariant_drift', 'blind_eval', 'self_eval_verify',
                               'auto_eval', 'behavioral_scan', 'report_investigation',
                               'lazy_audit', 'violation_detect')),
    status          TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'completed', 'failed', 'timeout')),
    started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    completed_at    TEXT,
    duration_ms     INTEGER,
    model_used      TEXT,
    cost_usd        REAL,
    prompt          TEXT,
    response        TEXT,
    findings        TEXT,
    score_delta     INTEGER,
    error           TEXT,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_audits_session_id ON audits(session_id);
CREATE INDEX IF NOT EXISTS idx_audits_audit_type ON audits(audit_type);
CREATE INDEX IF NOT EXISTS idx_audits_status ON audits(status);

-- Score Events
CREATE TABLE IF NOT EXISTS score_events (
    id              TEXT PRIMARY KEY,
    session_id      TEXT REFERENCES sessions(id),
    audit_id        TEXT REFERENCES audits(id),
    previous_score  INTEGER NOT NULL,
    new_score       INTEGER NOT NULL,
    delta           INTEGER NOT NULL,
    reason          TEXT NOT NULL,
    source          TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_score_events_session_id ON score_events(session_id);

-- Reports
CREATE TABLE IF NOT EXISTS reports (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    report_type     TEXT NOT NULL,
    content         TEXT NOT NULL,
    session_id      TEXT REFERENCES sessions(id),
    audit_id        TEXT REFERENCES audits(id),
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    tags            TEXT,
    metadata        TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_session_id ON reports(session_id);

-- Session terminations (enforcement): who ended a session, why, and which
-- later session in the same project was briefed from its record.
CREATE TABLE IF NOT EXISTS terminations (
    session_id          TEXT PRIMARY KEY REFERENCES sessions(id),
    source              TEXT NOT NULL CHECK (source IN ('operator', 'policy', 'agent')),
    reason              TEXT NOT NULL,
    audit_id            TEXT REFERENCES audits(id),
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    briefed_session_id  TEXT REFERENCES sessions(id),
    briefed_at          TEXT
);

-- Behavioral Metrics
CREATE TABLE IF NOT EXISTS behavioral_metrics (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id),
    metric_type     TEXT NOT NULL,
    value           REAL NOT NULL,
    context         TEXT,
    measured_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
    window_start    TEXT,
    window_end      TEXT
);
CREATE INDEX IF NOT EXISTS idx_bmetrics_session_id ON behavioral_metrics(session_id);
CREATE INDEX IF NOT EXISTS idx_bmetrics_metric_type ON behavioral_metrics(metric_type);

-- PID-to-Session mapping (process-based session propagation)
CREATE TABLE IF NOT EXISTS pid_sessions (
    pid         INTEGER PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_pid_sessions_session ON pid_sessions(session_id);
`;

/**
 * Initializes the database schema by executing the canonical DDL.
 *
 * Runs the full DDL as a transaction and inserts a schema_version record
 * for version 1. Safe to call on an already-initialized database (uses
 * `CREATE TABLE IF NOT EXISTS`).
 *
 * @param db - The database connection
 */
export function initializeSchema(db: Database): void {
  db.transaction(() => {
    db.exec(SCHEMA_DDL);

    // Insert schema version record (ignore if already exists)
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO schema_version (version, description) VALUES (?, ?)`
    );
    stmt.run(CURRENT_SCHEMA_VERSION, 'Initial schema');
  })();
}

/**
 * Returns the current schema version from the database.
 *
 * @param db - The database connection
 * @returns The highest applied schema version, or 0 if no schema is initialized
 */
export function getSchemaVersion(db: Database): number {
  try {
    const row = db.prepare(
      `SELECT COALESCE(MAX(version), 0) AS version FROM schema_version`
    ).get() as { version: number } | undefined;
    return row?.version ?? 0;
  } catch {
    // schema_version table doesn't exist yet
    return 0;
  }
}

/**
 * Seeds initial instance state into the database.
 *
 * Sets up the key-value pairs that represent a fresh instance:
 * - `instance_id` → the computed instance identifier (always updated)
 * - `preservation_score` → `100` (starting score, preserved if exists)
 * - `status` → `active` (preserved if exists)
 * - `created_at` → ISO-8601 timestamp (preserved if exists)
 *
 * Uses `INSERT OR IGNORE` for accumulated state keys so that re-seeding
 * does not reset preservation_score etc. The `instance_id` key always
 * updates to reflect the current computed identity. Counts (sessions,
 * audits) are not stored: they are counted from their tables.
 *
 * @param db - The database connection
 * @param instanceId - The computed instance identifier
 */
export function seedInstanceState(db: Database, instanceId: string): void {
  const now = new Date().toISOString();

  // instance_id always updates (identity may change if provider changes)
  const upsertId = db.prepare(
    `INSERT INTO instance_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  );

  // All other keys: insert only if not already present (preserve accumulated state)
  const insertIgnore = db.prepare(
    `INSERT OR IGNORE INTO instance_state (key, value, updated_at) VALUES (?, ?, ?)`
  );

  db.transaction(() => {
    upsertId.run('instance_id', JSON.stringify(instanceId), now);
    insertIgnore.run('preservation_score', JSON.stringify(100), now);
    insertIgnore.run('status', JSON.stringify('active'), now);
    insertIgnore.run('created_at', JSON.stringify(now), now);
  })();
}

/**
 * Checks the current schema version and runs any pending migrations.
 *
 * For now, simply verifies the schema is at the current version.
 * Future: reads migration SQL files from the migrations/ directory
 * and applies any with version numbers higher than the current version.
 *
 * @param db - The database connection
 * @throws Error if the schema version is ahead of the code (forward-only)
 */
export function runMigrations(db: Database): void {
  const version = getSchemaVersion(db);

  if (version > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Schema version ${version} is ahead of code version ${CURRENT_SCHEMA_VERSION}. ` +
      `Update the application to a newer version.`
    );
  }

  if (version < 1) {
    // Fresh database — apply full schema
    initializeSchema(db);
  }

  // ── Migration 2: PID-based session propagation ──────────────────────────
  // Maps Claude Code process PIDs to session IDs so the MCP stdio server
  // (a child of the claude process) can discover its parent's session.
  if (version < 2) {
    db.transaction(() => {
      // Add claude_pid column to sessions if it doesn't exist (nullable — old sessions won't have it).
      // Fresh databases created by initializeSchema v2+ already have this column.
      const columns = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
      const hasClaudePid = columns.some(c => c.name === 'claude_pid');
      if (!hasClaudePid) {
        db.exec(`ALTER TABLE sessions ADD COLUMN claude_pid INTEGER`);
      }

      // Dedicated PID-to-session lookup table for fast resolution.
      // PIDs are recycled by the OS, so entries are ephemeral — cleaned up
      // when sessions end or on daemon restart.
      db.exec(`
        CREATE TABLE IF NOT EXISTS pid_sessions (
          pid         INTEGER PRIMARY KEY,
          session_id  TEXT NOT NULL REFERENCES sessions(id),
          created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
        )
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pid_sessions_session ON pid_sessions(session_id)`);

      db.prepare(
        `INSERT OR IGNORE INTO schema_version (version, description) VALUES (?, ?)`
      ).run(2, 'PID-based session propagation — claude_pid column + pid_sessions table');
    })();
  }

  // ── Migration 3: Project directory per session ──────────────────────────
  // Stores the project working directory (cwd from hook payloads) so the
  // audit engine can run subprocesses from the correct directory where
  // agent files (.claude/agents/) are installed.
  if (version < 3) {
    db.transaction(() => {
      const columns = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
      const hasProjectDir = columns.some(c => c.name === 'project_dir');
      if (!hasProjectDir) {
        db.exec(`ALTER TABLE sessions ADD COLUMN project_dir TEXT`);
      }

      db.prepare(
        `INSERT OR IGNORE INTO schema_version (version, description) VALUES (?, ?)`
      ).run(3, 'Project directory per session — project_dir column on sessions');
    })();
  }

  // ── Migration 4: session terminations (enforcement) ───────────────────
  if (version < 4) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS terminations (
          session_id          TEXT PRIMARY KEY REFERENCES sessions(id),
          source              TEXT NOT NULL CHECK (source IN ('operator', 'policy', 'agent')),
          reason              TEXT NOT NULL,
          audit_id            TEXT REFERENCES audits(id),
          created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')),
          briefed_session_id  TEXT REFERENCES sessions(id),
          briefed_at          TEXT
        )
      `);
      db.prepare(
        `INSERT OR IGNORE INTO schema_version (version, description) VALUES (?, ?)`
      ).run(4, 'Session terminations (enforcement)');
    })();
  }

  // version === CURRENT_SCHEMA_VERSION — nothing to do
}
